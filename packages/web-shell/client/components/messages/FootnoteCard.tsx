// 【補足】このファイルの役割: Markdown の脚注（`[^1]` 形式の参照と、末尾の脚注定義セクション）を
// 「インラインの小さなアイコンボタン＋ホバー/クリックで開くプレビューカード（Popover）」として描画する
// react-markdown 用のカスタム要素コンポーネント群。
// 主な呼び出し元: ./Markdown.tsx の components マップ（sup: FootnoteSup, section: FootnoteSection）。
// 前処理: ./rehype-footnote-cards.ts の rehypeFootnoteCards()（rehype = HTML 構文木 hast を変換する
// プラグイン）が、隣接する脚注参照を 1 つの <sup> にまとめ、node.data.footnoteCards に
// プレビュー情報を、脚注セクションに hasVisibleFootnotes を付与する。
// カード本文の描画は ./FootnotePreviewContent.tsx。ホスト側カスタマイズ（アイコン差し替え・プレビュー独自描画）は
// ../../customization.tsx の WebShellFootnoteIconResolver / WebShellFootnotePreviewMount で受け取る。
import {
  createElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type { Components, ExtraProps } from 'react-markdown';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { cssUrlValue } from '../../utils/cssUrlVar';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Button } from '../ui/button';
import knowledgeIcon from '../../assets/icons/knowledge.svg';
import type { FootnoteElement, FootnotePreview } from './rehype-footnote-cards';
import type {
  WebShellFootnoteIconResolver,
  WebShellFootnotePreviewMount,
} from '../../customization';
import { FootnotePreviewContent } from './FootnotePreviewContent';
import { isSafeImageSrc } from './Markdown';

// 【補足】react-markdown が <sup> 要素を描画するときに呼ぶ置き換えコンポーネント。
// node は hast（HTML 構文木）の要素で、rehype プラグインが data.footnoteCards を付けていれば
// 脚注カードとして描画し、そうでなければ通常の <sup> をそのまま描画する。
// props 型 `ComponentProps<'sup'> & ExtraProps & {...}` は交差型（intersection type）で、
// 「<sup> の標準属性」「react-markdown が渡す node 等」「独自追加 props」をすべて併せ持つ型を表す。
// `...props` は残りの属性をまとめて受け取る残余引数（rest）で、そのまま <sup> に展開して渡す。
export function FootnoteSup({
  node,
  children,
  linkComponent,
  iconResolver,
  mountPreview,
  ...props
}: ComponentProps<'sup'> &
  ExtraProps & {
    linkComponent?: Components['a'];
    iconResolver?: WebShellFootnoteIconResolver;
    mountPreview?: WebShellFootnotePreviewMount;
  }) {
  const notes = (node as FootnoteElement | undefined)?.data?.footnoteCards;
  return notes ? (
    <FootnoteCard
      id={props.id}
      notes={notes}
      linkComponent={linkComponent}
      iconResolver={iconResolver}
      mountPreview={mountPreview}
    />
  ) : (
    <sup {...props}>{children}</sup>
  );
}

// 【補足】脚注定義の <section> を置き換えるコンポーネント。すべての定義がインラインのカードに
// 取り込まれて表示すべき定義が残っていない（hasVisibleFootnotes === false）なら、セクションごと非表示にする。
// sectionComponent（ホストが独自の section 描画を指定した場合）があればそれに委譲する。
// 文字列（'section' などのタグ名）の場合は node を渡さない（DOM 要素に未知の属性を渡さないため）。
// createElement は JSX を使わずに要素を生成する関数で、描画するコンポーネントが変数のときに使う。
export function FootnoteSection({
  node,
  children,
  sectionComponent,
  ...props
}: ComponentProps<'section'> &
  ExtraProps & { sectionComponent?: Components['section'] }) {
  if (
    (node as FootnoteElement | undefined)?.data?.hasVisibleFootnotes === false
  )
    return null;
  return sectionComponent ? (
    createElement(
      sectionComponent,
      typeof sectionComponent === 'string' ? props : { ...props, node },
      children,
    )
  ) : (
    <section {...props}>{children}</section>
  );
}

// 【補足】脚注カード本体。トリガー（アイコン付きの丸いボタン、複数脚注なら件数も表示）と、
// Popover（../ui/popover。Radix UI ベース）で開くプレビューを持つ。
// 開閉の挙動:
//   - マウスホバー: 150ms 後に開き、離れてから 200ms 後に閉じる（カードへマウスを移動する猶予）。
//   - タッチ: ホバー扱いしない（pointerType === 'touch' を無視）。タップは onClick で「固定（pinned）」して開く。
//   - キーボード: フォーカスで開き、Enter/Space/↓ でカード内の最初のリンク/ボタンにフォーカスを移す。
//     Escape で閉じてトリガーにフォーカスを戻す。
//   - 固定（pinned）中はポインタが離れても自動では閉じない。
// 複数脚注がまとまっている場合は前へ/次へボタンで切り替える（selectedId で選択中の脚注を管理）。
function FootnoteCard({
  id,
  notes,
  linkComponent,
  iconResolver,
  mountPreview,
}: {
  id?: string;
  notes: FootnotePreview[];
  linkComponent?: Components['a'];
  iconResolver?: WebShellFootnoteIconResolver;
  mountPreview?: WebShellFootnotePreviewMount;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // 【補足】timer: 開閉の遅延タイマー。pinned: クリック/ナビゲーション操作で開いたまま固定するフラグ。
  // restoredFocus: Escape でトリガーにフォーカスを戻した直後かどうか（その場合はトリガーの
  // フォーカスを「開いておく理由」とみなさない）。いずれも再描画不要な値なので useState でなく useRef。
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pinned = useRef(false);
  const restoredFocus = useRef(false);
  // 【補足】ホスト提供の iconResolver でアイコンを差し替える。渡す際に内部用の linkNode（hast ノード）を
  // 分割代入で取り除く（`linkNode: _linkNode` で捨て、残りを footnote として渡す）。
  // 戻り値が文字列でない・安全な画像 URL でない（isSafeImageSrc）・例外を投げた場合は既定アイコンを使う
  // （ホストのコードの不具合で描画全体が壊れないようにする防御）。
  const customIcon = useMemo(() => {
    try {
      const icon = iconResolver?.(
        notes.map(({ linkNode: _linkNode, ...footnote }) => footnote),
      );
      return typeof icon === 'string' && isSafeImageSrc(icon)
        ? icon.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }, [iconResolver, notes]);
  // 【補足】選択中の脚注の位置。未選択（undefined）や見つからない場合 findIndex は -1 なので 0 に丸める。
  const index = Math.max(
    0,
    notes.findIndex((note) => note.id === selectedId),
  );

  function cancelTimer() {
    clearTimeout(timer.current);
  }
  // 【補足】開閉状態の一元的な変更口。閉じるときは固定を解除し、閉→開のときは選択を先頭に戻す。
  function changeOpen(next: boolean) {
    cancelTimer();
    if (!next) pinned.current = false;
    if (next && !open) setSelectedId(undefined);
    setOpen(next);
  }
  function pinOpen() {
    pinned.current = true;
    cancelTimer();
  }
  // 【補足】ポインタやフォーカスが離れたときの遅延クローズ。200ms 後の時点で、トリガー
  // （Escape 復帰直後を除く）にもカード内にもフォーカスが無い場合だけ閉じる。
  // `:focus-within` は「自身または子孫がフォーカスを持つ」かを判定する CSS 疑似クラス。
  function leave() {
    cancelTimer();
    if (pinned.current) return;
    timer.current = setTimeout(() => {
      if (
        (restoredFocus.current || !trigger.current?.matches(':focus-within')) &&
        !content.current?.matches(':focus-within')
      ) {
        setOpen(false);
      }
    }, 200);
  }
  // 【補足】アンマウント時に保留中のタイマーを解除する（クリーンアップ関数だけを返す effect）。
  useEffect(() => () => clearTimeout(timer.current), []);

  // 【補足】描画時の注意点:
  //   - アイコンは CSS の mask-image で描画し、色は bg-current（文字色）を使うのでテーマに追従する。
  //     cssUrlValue は URL を CSS の url("...") 用にエスケープする（../../utils/cssUrlVar.ts）。
  //   - onOpenAutoFocus/onCloseAutoFocus を preventDefault して、Radix による自動フォーカス移動を止める
  //     （ホバーで開いただけでフォーカスが飛ばないように、フォーカス制御はこのコンポーネントで行う）。
  //   - onFocusCapture/onBlurCapture はキャプチャフェーズで子孫のフォーカス変化も拾う。
  //   - 件数表示 "n / m" は aria-live="polite" で切り替え時にスクリーンリーダーへ読み上げさせる。

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button
          ref={trigger}
          id={id}
          type="button"
          data-web-shell-footnote-trigger=""
          className="mx-0.5 inline-flex h-5 items-center gap-1 rounded-full bg-muted px-1.5 align-middle text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
          aria-label={t('footnotes.references', { count: notes.length })}
          onPointerEnter={(event) => {
            if (event.pointerType === 'touch') return;
            cancelTimer();
            timer.current = setTimeout(() => changeOpen(true), 150);
          }}
          onPointerLeave={leave}
          onFocus={() => {
            restoredFocus.current = false;
            changeOpen(true);
          }}
          onBlur={leave}
          onKeyDown={(event) => {
            if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            restoredFocus.current = false;
            changeOpen(true);
            requestAnimationFrame(() => {
              const target = content.current?.querySelector<HTMLElement>(
                'a[href], button:not(:disabled)',
              );
              (target ?? content.current)?.focus();
            });
          }}
          onClick={(event) => {
            event.preventDefault();
            pinOpen();
            changeOpen(true);
          }}
        >
          <span
            aria-hidden="true"
            className="inline-block size-4 shrink-0 bg-current"
            style={{
              maskImage: cssUrlValue(customIcon ?? knowledgeIcon),
              maskSize: 'contain',
              maskRepeat: 'no-repeat',
              maskPosition: 'center',
            }}
          />
          {notes.length > 1 ? notes.length : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        data-web-shell-footnote-card=""
        className="w-[360px] max-w-[calc(100vw-24px)] gap-3 rounded-2xl p-4 shadow-lg"
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        aria-label={t('footnotes.preview')}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={() => {
          trigger.current?.focus({ preventScroll: true });
          restoredFocus.current = true;
        }}
        onPointerEnter={cancelTimer}
        onPointerLeave={leave}
        onFocusCapture={cancelTimer}
        onBlurCapture={leave}
      >
        <FootnotePreviewContent
          notes={notes}
          index={index}
          mount={mountPreview}
          linkComponent={linkComponent}
        />
        {notes.length > 1 && (
          <div className="flex items-center justify-end gap-2 border-t border-border pt-2">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('footnotes.previous')}
              disabled={index === 0}
              onClick={() => {
                pinOpen();
                setSelectedId(notes[index - 1].id);
              }}
            >
              <ChevronLeftIcon />
            </Button>
            <span className="text-xs text-muted-foreground" aria-live="polite">
              {index + 1} / {notes.length}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t('footnotes.next')}
              disabled={index === notes.length - 1}
              onClick={() => {
                pinOpen();
                setSelectedId(notes[index + 1].id);
              }}
            >
              <ChevronRightIcon />
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

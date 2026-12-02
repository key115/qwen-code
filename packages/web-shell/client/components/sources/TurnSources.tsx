import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useWebShellCustomization,
  type WebShellSource,
} from '../../customization';
import { useI18n } from '../../i18n';
import { cssUrlValue } from '../../utils/cssUrlVar';
import { getShadowAwareActiveElement } from '../../utils/dom';
import knowledgeIcon from '../../assets/icons/knowledge.svg';
import { isSafeImageSrc } from '../messages/Markdown';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { SourceList } from './SourceList';

// 【補足】このファイルの役割: アシスタントの 1 ターン（1 回の応答）で参照された情報源の件数を
// 小さなボタンで表示し、ホバー・フォーカス・クリックでポップオーバー（Popover）に一覧
// （./SourceList.tsx）を出すコンポーネント。
// 主な呼び出し元: components/messages/AssistantMessage.tsx。ターンと情報源の対応付けは
// ./sourceEntries.ts の getSourcesByTurn()（components/MessageList.tsx から呼ばれる）で計算される。
// 【補足】開閉の挙動:
// - ポインターを載せる/フォーカスすると開き、離れると 200ms 後に閉じる（ボタンとポップオーバー間の移動を許すため）
// - クリックすると「固定（pinned）」され、ポインターが離れても閉じない
// - タッチ操作ではホバーで開かない（pointerType === 'touch' を除外）
// - Enter / Space / ↓ キーで開き、ポップオーバー内の最初のボタンへフォーカスを移す
export function TurnSources({
  sources,
  onOpen,
}: {
  sources: readonly WebShellSource[];
  onOpen?: (source: WebShellSource) => void;
}) {
  const { t } = useI18n();
  const { getAssistantSourcesIcon } = useWebShellCustomization();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // 【補足】pinned: クリックで固定表示中か。restoredFocus: Esc 等でフォーカスをボタンへ戻した直後か
  // （戻したフォーカスによって閉じる判定が妨げられないようにするため）。timer: 遅延クローズ用タイマー。
  const pinned = useRef(false);
  const restoredFocus = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 【補足】埋め込み先（ホストアプリ）がカスタマイズで情報源アイコンを差し替えられる。ホスト提供の関数は
  // 信頼できないため、例外を握りつぶし、isSafeImageSrc() で安全な画像 URL の場合だけ採用する。
  // 採用されなければ既定の knowledge.svg を使う。
  const icon = useMemo(() => {
    try {
      const value = getAssistantSourcesIcon?.(sources);
      return typeof value === 'string' && isSafeImageSrc(value)
        ? value.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }, [getAssistantSourcesIcon, sources]);
  const cancel = () => clearTimeout(timer.current);
  const show = () => {
    cancel();
    setOpen(true);
  };
  // 【補足】ポインター/フォーカスが離れたときの遅延クローズ。200ms 後に、ボタンにもポップオーバーにも
  // フォーカスが残っていなければ閉じる。`:focus-within` は子孫にフォーカスがあるかを判定する CSS 疑似クラス。
  const leave = () => {
    cancel();
    if (pinned.current) return;
    timer.current = setTimeout(() => {
      if (
        (restoredFocus.current || !trigger.current?.matches(':focus-within')) &&
        !content.current?.matches(':focus-within')
      )
        setOpen(false);
    }, 200);
  };
  // 【補足】アンマウント時にタイマーを解除する。情報源が 0 件なら何も描画しない
  // （フック呼び出しの後で早期 return するのは、React のフックの呼び出し順を一定に保つため）。
  // ポップオーバー内の SourceList で項目を開いたら、フォーカスをボタンへ戻して固定を解除し、閉じる。
  // getShadowAwareActiveElement は Shadow DOM 内に埋め込まれた場合でも実際のフォーカス要素を得るためのもの。
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!sources.length) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        cancel();
        if (!value) pinned.current = false;
        setOpen(value);
      }}
    >
      <PopoverTrigger asChild>
        <button
          ref={trigger}
          type="button"
          data-web-shell-turn-sources-trigger=""
          className="inline-flex h-5 items-center gap-1 rounded-[5px] px-1 text-[11px] leading-[1.4] text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onPointerEnter={(event) => {
            if (event.pointerType !== 'touch') show();
          }}
          onPointerLeave={leave}
          onFocus={() => {
            restoredFocus.current = false;
            show();
          }}
          onBlur={leave}
          onClick={(event) => {
            event.preventDefault();
            pinned.current = true;
            show();
          }}
          onKeyDown={(event) => {
            if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            restoredFocus.current = false;
            show();
            requestAnimationFrame(() =>
              content.current
                ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
                ?.focus(),
            );
          }}
        >
          <span
            aria-hidden="true"
            className={`size-3.5 shrink-0 bg-current ${icon ? '' : '-translate-y-px'}`}
            style={{
              maskImage: cssUrlValue(icon ?? knowledgeIcon),
              maskSize: 'contain',
              maskPosition: 'center',
              maskRepeat: 'no-repeat',
            }}
          />
          {t('sources.count', { count: sources.length })}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        data-web-shell-turn-sources=""
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="w-[360px] max-w-[calc(100vw-24px)] rounded-2xl p-4"
        aria-label={t('sources.currentTurn')}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={() => {
          trigger.current?.focus({ preventScroll: true });
          restoredFocus.current = true;
        }}
        onPointerEnter={cancel}
        onPointerLeave={leave}
        onFocusCapture={cancel}
        onBlurCapture={leave}
      >
        <div className="text-xs text-muted-foreground">
          {t('sources.currentTurn')}
        </div>
        <div
          className="-mx-1.5 max-h-[min(50vh,320px)] overflow-y-auto overscroll-contain px-1.5"
          tabIndex={0}
        >
          <SourceList
            entries={sources}
            onOpen={
              onOpen
                ? (source) => {
                    onOpen(source);
                    if (
                      content.current?.contains(
                        getShadowAwareActiveElement(content.current),
                      )
                    ) {
                      trigger.current?.focus({ preventScroll: true });
                      restoredFocus.current = true;
                    }
                    pinned.current = false;
                    setOpen(false);
                  }
                : undefined
            }
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

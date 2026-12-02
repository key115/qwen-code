// 【補足】このファイルの役割: 承認待ち（ToolApproval）や質問待ち（AskUserQuestion）のカードに表示する
// 「ブラウザ通知」ベルアイコンと、その設定ポップオーバー（Popover）を提供する。
// エージェントのターン終了や承認要求を、タブが裏にあっても OS のデスクトップ通知で知らせるための入口。
// - 呼び出し元: ./ToolApproval.tsx、./AskUserQuestion.tsx（どちらも <BrowserNotificationControl /> を描画）
// - 状態の実体: ../../browser-turn-notifications.tsx が Notification API の権限・有効/無効を管理し、
//   ../../browser-notification-settings-context.ts の React Context 経由でここに渡す。
//   Context が無い（通知機能が組み込まれていない）環境では何も描画しない。
import { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  BellRing,
  ChevronDownIcon,
  CircleCheckIcon,
} from 'lucide-react';
import { useBrowserNotificationSettings } from '../../browser-notification-settings-context';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement } from '../../utils/dom';
import { Button } from '../ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '../ui/popover';

export function BrowserNotificationControl() {
  const settings = useBrowserNotificationSettings();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // 【補足】restoredFocus: Escape でポップオーバーからトリガーボタンへフォーカスを戻した直後かどうか。
  // 戻した直後はトリガーにフォーカスがあっても「閉じてよい」と判断するために使う（leave() 参照）。
  const restoredFocus = useRef(false);
  // 【補足】pending を ref にも写しているのは、setTimeout のコールバック（leave 内）が古い
  // クロージャの値ではなく最新の「権限リクエスト中か」を読めるようにするため（毎レンダーで上書き）。
  const pending = useRef(settings?.pending);
  pending.current = settings?.pending;
  // 【補足】ReturnType<typeof setTimeout> は「setTimeout の戻り値の型」を取り出すユーティリティ型。
  // ブラウザ（number）と Node（Timeout オブジェクト）で型が違うため、環境非依存に書ける。
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 【補足】マウント時に一度だけ通知権限の要求を試みる。実際に要求するかの判定（未決定状態か、
  // 以前に試行済みか、ユーザーが明示的に無効化したか）は browser-turn-notifications.tsx 側の
  // requestPermissionOnce が localStorage を使って行う。
  // 2 つ目の useEffect はアンマウント時に閉じるタイマーを破棄する（クリーンアップのみ）。
  // フックは条件分岐より前に呼ぶ必要がある（React のフック規則）ので、null を返す判定はこの後に置く。
  const requestPermissionOnce = settings?.requestPermissionOnce;
  useEffect(() => requestPermissionOnce?.(), [requestPermissionOnce]);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!settings) return null;

  // 【補足】enabled: ユーザー設定が ON かつブラウザ権限が granted のときだけ「実際に通知が届く」状態。
  // canAuthorize: 権限が未決定（default）か許可済みなら有効化ボタンを押せる。denied はブラウザ設定から
  // しか戻せないので押せない。
  // status: 表示メッセージの i18n キー接尾辞（browserNotifications.<status>）。優先順位は
  // 要求中 → API 非対応 → 拒否済み → 有効 → エラー → 未決定 → 無効 の順で、ネストした三項演算子で決める。

  const enabled = settings.enabled && settings.permission === 'granted';
  const canAuthorize =
    settings.permission === 'default' || settings.permission === 'granted';
  const status = settings.pending
    ? 'requesting'
    : settings.permission === 'unavailable'
      ? 'unavailable'
      : settings.permission === 'denied'
        ? 'denied'
        : enabled
          ? 'helpEnabled'
          : settings.error
            ? 'error'
            : settings.permission === 'default'
              ? 'helpWaiting'
              : 'disabled';
  const Icon = enabled
    ? BellRing
    : settings.permission === 'default'
      ? Bell
      : BellOff;
  // 【補足】ホバー/フォーカスで開く「ツールチップ風」のポップオーバー。
  // show(): 閉じる予約を取り消し、最新の権限状態を読み直してから開く（ブラウザ設定で権限が
  // 変わっている可能性があるため）。
  // leave(): 200ms 後に閉じる予約をする。ボタン→ポップオーバー間のマウス移動で一瞬外れても
  // 閉じないための猶予。権限ダイアログ表示中（pending）や、どちらかの要素内にフォーカスが残っている
  // 場合は閉じない（キーボード操作のユーザーを置き去りにしないため）。
  const cancelClose = () => clearTimeout(timer.current);
  const show = () => {
    cancelClose();
    settings.refreshPermission();
    setOpen(true);
  };
  const leave = () => {
    cancelClose();
    timer.current = setTimeout(() => {
      if (pending.current) return;
      if (
        (restoredFocus.current || !trigger.current?.matches(':focus-within')) &&
        !content.current?.matches(':focus-within')
      )
        setOpen(false);
    }, 200);
  };

  // 【補足】JSX 内の主なイベント処理の意図:
  // - トリガー: タッチ操作ではホバーで開かない（タップ＝クリックで開く）。クリックは Radix の既定の
  //   開閉トグルを preventDefault で止め、常に「開く」だけにする。Enter / Space / ↓ キーでは開いた後、
  //   次フレーム（requestAnimationFrame）でポップオーバー本体へフォーカスを移す。
  // - ポップオーバー: Radix の自動フォーカス移動（open/close 時）を無効化し、フォーカスを奪わない。
  //   Escape は親（承認カード等）へ伝播させず、フォーカスがこの UI 内にあった場合だけトリガーへ戻す。
  //   mousedown / keydown も stopPropagation して、親カードのショートカット処理に拾われないようにする。
  // - 有効化ボタン: setEnabled(true) で権限要求（OS ダイアログ）を待ち、その後フォーカスが
  //   どこにも無い・押したボタン自身・body に落ちていればトリガーへ戻す。getShadowAwareActiveElement は
  //   Shadow DOM 内に埋め込まれた場合でも実際のアクティブ要素を取得するヘルパー（../../utils/dom）。
  // - persistent=false（localStorage へ保存できなかった、または未保存）のときは「この設定は一時的」の注意文を出す。
  return (
    <span
      className="ml-auto inline-flex shrink-0"
      data-web-shell-notification-open={open || undefined}
    >
      <Popover
        open={open}
        onOpenChange={(next) => {
          cancelClose();
          setOpen(next);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="icon-xs"
            className={enabled ? 'text-primary' : 'text-muted-foreground'}
            aria-label={t('browserNotifications.label')}
            title={t(`browserNotifications.${status}`)}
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
              show();
            }}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
              event.preventDefault();
              event.stopPropagation();
              restoredFocus.current = false;
              show();
              requestAnimationFrame(() =>
                content.current?.focus({ preventScroll: true }),
              );
            }}
          >
            <Icon aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          ref={content}
          data-web-shell-notification-help
          align="end"
          side="top"
          collisionPadding={12}
          className="max-h-[min(70vh,520px,var(--radix-popover-content-available-height))] w-[360px] max-w-[calc(100vw-24px)] gap-3 overflow-auto p-4 text-xs leading-5"
          aria-label={t('browserNotifications.label')}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.stopPropagation();
            if (
              content.current?.matches(':focus-within') ||
              trigger.current?.matches(':focus-within')
            ) {
              trigger.current?.focus({ preventScroll: true });
              restoredFocus.current = true;
            }
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={leave}
          onFocusCapture={cancelClose}
          onBlurCapture={leave}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <PopoverTitle className="text-base font-semibold">
            {t('browserNotifications.label')}
          </PopoverTitle>
          <div role="status">
            {status === 'helpEnabled' ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled
                className="w-full disabled:opacity-100"
              >
                <CircleCheckIcon
                  aria-hidden="true"
                  className="text-[var(--success-color)]"
                />
                {t('browserNotifications.helpEnabled')}
              </Button>
            ) : (
              <p>{t(`browserNotifications.${status}`)}</p>
            )}
          </div>
          {!enabled && (
            <Button
              type="button"
              size="sm"
              disabled={!canAuthorize || settings.pending}
              onClick={async (event) => {
                const button = event.currentTarget;
                await settings.setEnabled(true);
                const active = getShadowAwareActiveElement(trigger.current);
                if (
                  !active ||
                  active === button ||
                  active === trigger.current?.ownerDocument.body
                )
                  trigger.current?.focus({ preventScroll: true });
              }}
            >
              {t(
                settings.permission === 'granted'
                  ? 'browserNotifications.enable'
                  : 'browserNotifications.allow',
              )}
            </Button>
          )}
          {enabled && settings.error && (
            <p className="text-muted-foreground">
              {t('browserNotifications.error')}
            </p>
          )}
          {!settings.persistent && (
            <p className="text-muted-foreground">
              {t('browserNotifications.temporary')}
            </p>
          )}
          <p>{t('browserNotifications.helpWhen')}</p>
          <p className="text-muted-foreground">
            {t('browserNotifications.helpSystem')}
          </p>
          <details className="group shrink-0">
            <summary className="flex cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
              macOS
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3.5 transition-transform group-open:rotate-180"
              />
            </summary>
            <p className="mt-1 text-muted-foreground">
              {t('browserNotifications.helpMac')}
            </p>
          </details>
          <details className="group shrink-0">
            <summary className="flex cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
              Windows
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3.5 transition-transform group-open:rotate-180"
              />
            </summary>
            <p className="mt-1 text-muted-foreground">
              {t('browserNotifications.helpWindows')}
            </p>
          </details>
        </PopoverContent>
      </Popover>
    </span>
  );
}

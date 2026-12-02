// 【補足】このファイルの役割: タブ切り替え UI 部品群（shadcn/ui ベース、Radix UI の Tabs を使用）。
// 構成: Tabs（ルート、value / onValueChange）/ TabsList（タブボタンの並び）/ TabsTrigger（各タブ）/ TabsContent（各タブの中身）。
// Web Shell 独自の拡張: variant='default' の TabsList では、選択中タブの背後に白い「ピル」（tabs-list-indicator）を
// 絶対配置し、タブ切り替え時に滑らかにスライドさせる（useSlidingIndicator フック）。
// variant='line' では代わりに選択中タブの下（縦向きなら右）に線を表示する。
import { forwardRef, useLayoutEffect, useRef, useState } from 'react';
import type {
  ComponentProps,
  ComponentPropsWithoutRef,
  CSSProperties,
  RefObject,
} from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Tabs as TabsPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';

// 【補足】ルート。orientation（'horizontal' / 'vertical'）を data-orientation として DOM に出し、
// 子孫が group-data-horizontal/tabs 等で向きに応じたレイアウトを選ぶ。
function Tabs({
  className,
  orientation = 'horizontal',
  ...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      orientation={orientation}
      data-slot="tabs"
      data-orientation={orientation}
      className={cn(
        'group/tabs flex gap-2 data-horizontal:flex-col',
        className,
      )}
      {...props}
    />
  );
}

const tabsListVariants = cva(
  'group/tabs-list relative inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none',
  {
    variants: {
      variant: {
        default: 'bg-muted',
        line: 'gap-1 bg-transparent',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

// Measures the active trigger and positions the sliding pill behind it.
// MutationObserver (not the Tabs value) drives re-measurement so uncontrolled
// roots and keyboard navigation are covered; ResizeObserver keeps the pill
// glued to the trigger across container resizes.
//
// 日本語
// アクティブなタブ（trigger）の位置と大きさを測り、その背後にスライドするピルを配置する。
// 再計測のきっかけを Tabs の value ではなく MutationObserver（DOM 属性の変化監視）にしているのは、
// value を外から渡さない非制御（uncontrolled）のルートやキーボード操作による切り替えにも対応するため。
// ResizeObserver により、コンテナのサイズが変わってもピルが trigger にぴったり追従する。
//
// 【補足】引数: listRef は TabsList の DOM 要素への参照、enabled は計測を行うか（variant='default' のときだけ true）。
// 戻り値: style（ピルの left/top/width/height/opacity）と animated（CSS トランジションを有効にするか）。
// useLayoutEffect は DOM 更新後・ブラウザ描画前に同期実行されるため、計測結果を描画前に反映できちらつかない。
function useSlidingIndicator(
  listRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  const [frame, setFrame] = useState<{
    style: CSSProperties;
    animate: boolean;
  }>({ style: { opacity: 0 }, animate: false });
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !enabled) {
      return;
    }

    // Transitions arm one frame after the first measurable box, so the
    // initial position — and a reveal from display:none — snap instead of
    // flying in from the origin.
    //
    // 日本語
    // トランジション（アニメーション）は、最初に計測可能な大きさが得られた 1 フレーム後に有効化（arm）する。
    // これにより初期位置や display:none からの再表示では、原点から飛んでくるのではなく即座にその位置へ配置される。
    // 【補足】requestAnimationFrame は次の描画フレームの直前にコールバックを実行するブラウザ API。
    let armed = false;
    let armFrame: number | undefined;
    const arm = () => {
      if (armed) {
        return;
      }
      armed = true;
      armFrame = requestAnimationFrame(() => setReady(true));
    };

    // 【補足】アクティブなタブ（data-state="active"）を探し、TabsList 基準の相対座標を計算する
    // （リスト自体がスクロールしている場合に備えて scrollLeft/scrollTop を加算）。
    // アクティブなタブが無ければピルを非表示（opacity: 0）にする。幅が 0 より大きい（実際に表示されている）ときだけ arm する。
    const measure = (animate: boolean) => {
      const active = list.querySelector<HTMLElement>(
        '[data-slot="tabs-trigger"][data-state="active"]',
      );
      if (!active) {
        setFrame((previous) => ({
          animate: false,
          style: { ...previous.style, opacity: 0 },
        }));
        return;
      }
      const listRect = list.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      setFrame({
        animate,
        style: {
          left: rect.left - listRect.left + list.scrollLeft,
          top: rect.top - listRect.top + list.scrollTop,
          width: rect.width,
          height: rect.height,
          // The trigger fades when disabled; inline styles beat classes, so
          // the pill's dimming has to live in the same inline write.
          // trigger は無効化（disabled）時に薄く表示される。インラインスタイルはクラスより優先されるため、
          // ピルを薄くする指定も同じインラインスタイルの書き込みの中で行う必要がある。
          opacity: active.matches(':disabled') ? 0.5 : 1,
        },
      });
      if (rect.width > 0) {
        arm();
      }
    };

    measure(false);

    const mutationObserver = new MutationObserver(() => measure(true));
    mutationObserver.observe(list, {
      attributes: true,
      attributeFilter: ['data-state', 'disabled'],
      childList: true,
      subtree: true,
    });
    // Resize-driven moves skip the transition so the pill tracks a drag 1:1
    // instead of easing toward each intermediate target.
    // リサイズによる移動ではトランジションを省略し、ドラッグ中もピルが 1:1 で追従するようにする
    // （途中の各目標位置へイージングしながら遅れて動くのを防ぐ）。
    const resizeObserver = new ResizeObserver(() => measure(false));
    resizeObserver.observe(list);

    return () => {
      if (armFrame !== undefined) {
        cancelAnimationFrame(armFrame);
      }
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
    // 【補足】↑ 戻り値はクリーンアップ関数。未実行の requestAnimationFrame を取り消し、両 Observer の監視を解除する。
  }, [listRef, enabled]);

  return { style: frame.style, animated: ready && frame.animate };
}

// 【補足】TabsList の props 型。asChild を Omit で除外しているのは、内部でインジケーター（span）を子として追加するため
// asChild（子要素 1 つに props をマージする仕組み）とは両立しないため【推測】。
type TabsListProps = Omit<
  ComponentPropsWithoutRef<typeof TabsPrimitive.List>,
  'asChild'
> &
  VariantProps<typeof tabsListVariants>;

const TabsList = forwardRef<HTMLDivElement, TabsListProps>(function TabsList(
  { className, variant, children, ...props },
  forwardedRef,
) {
  const resolvedVariant = variant ?? 'default';
  const listRef = useRef<HTMLDivElement | null>(null);
  const { style, animated } = useSlidingIndicator(
    listRef,
    resolvedVariant === 'default',
  );

  // 【補足】コールバック ref で、内部用の listRef と外部から渡された forwardedRef の両方に同じ DOM 要素を設定する
  // （ref のマージ）。forwardedRef は関数 ref とオブジェクト ref（useRef の戻り値）のどちらもあり得るので両方に対応している。
  const setRefs = (node: HTMLDivElement | null) => {
    listRef.current = node;
    if (typeof forwardedRef === 'function') {
      forwardedRef(node);
    } else if (forwardedRef) {
      forwardedRef.current = node;
    }
  };

  return (
    <TabsPrimitive.List
      ref={setRefs}
      data-slot="tabs-list"
      data-variant={resolvedVariant}
      className={cn(tabsListVariants({ variant: resolvedVariant }), className)}
      {...props}
    >
      {resolvedVariant === 'default' && (
        <span
          data-slot="tabs-list-indicator"
          aria-hidden
          className={cn(
            'absolute rounded-md border border-transparent bg-background shadow-sm dark:border-input dark:bg-input/30',
            animated &&
              'transition-[left,width,top,height] duration-200 ease-out motion-reduce:transition-none',
          )}
          style={style}
        />
      )}
      {children}
    </TabsPrimitive.List>
  );
});

// 【補足】各タブボタン。選択中は Radix が data-active（data-state="active"）を付け、文字色を濃くする。
// after 疑似要素は variant='line' の TabsList 内でのみ表示される下線（縦向きなら右側の線）。
const TabsTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(function TabsTrigger({ className, ...props }, ref) {
  return (
    <TabsPrimitive.Trigger
      ref={ref}
      data-slot="tabs-trigger"
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 dark:text-muted-foreground dark:hover:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        'data-active:text-foreground dark:data-active:text-foreground',
        'after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-[-5px] group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-right-1 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-active:after:opacity-100',
        className,
      )}
      {...props}
    />
  );
});

function TabsContent({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('flex-1 text-sm outline-none', className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };

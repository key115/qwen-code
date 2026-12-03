import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { UploadIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWebShellPortalRoot } from '../portalRoot';
import {
  FILE_PROVIDER_ID,
  sanitizeDisplayText,
  type AtMentionMenuState,
} from '../hooks/useAtMentionMenu';
import { cssUrlVar } from '../utils/cssUrlVar';
import { POPOVER_MIN_HEIGHT, readPopoverSafeTop } from '../utils/popoverRoom';
import styles from './ChatEditor.module.css';
import { isSafeImageSrc } from './messages/Markdown';

// 【補足】このファイルの役割:
// 入力欄で `@` を打ったときに出る「@ メンション」メニュー（ファイル・MCP リソース等を参照として挿入する）の
// 描画コンポーネント。状態とキー操作のロジックは hooks/useAtMentionMenu.ts が持ち、
// components/ChatEditor.tsx がその状態（menu）とコールバックを渡してこのパネルを表示する。
// - 2 階層: level === 'categories'（プロバイダー＝「ファイル」「MCP」などの分類一覧）→
//   level === 'items'（選んだプロバイダーの項目一覧。検索欄とタブ付き）。
// - createPortal で Web Shell のポータルルート（無ければ document.body）に描画し、入力欄の上に浮かせる。
// - ARIA の listbox / option / aria-activedescendant を使い、スクリーンリーダーでも選択項目が分かるようにする。

// 【補足】ポータル先は入力欄とは別の DOM 位置になるため、入力欄の CSS 変数（テーマ色・フォント）が継承されない。
// そこでアンカー要素から読み取ってパネルにコピーする変数の一覧。
const AT_PANEL_THEME_VARS = [
  '--chat-editor-accent-color',
  '--chat-editor-text-primary',
  '--accent',
  '--background',
  '--foreground',
  '--muted-foreground',
  '--chat-editor-border-color',
  '--font-sans',
];

// 【補足】props:
// - menu: useAtMentionMenu が管理するメニュー状態（階層・候補・選択位置・検索語など）。
// - anchorRef: 位置合わせの基準となる要素（入力欄）。panelRef: パネル自身（幅の計測や外側クリック判定用）。
// - compact: 狭い画面向けの余白。
// - onSelect / onAccept / onBack / onSearch / onSelectTab: 選択移動・確定・戻る・検索・タブ切替。
//   いずれも処理したかどうかを boolean で返す。
export function AtMentionPanel({
  menu,
  anchorRef,
  panelRef,
  compact,
  onSelect,
  onAccept,
  onBack,
  onSearch,
  onSelectTab,
}: {
  menu: AtMentionMenuState;
  anchorRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  compact?: boolean;
  onSelect: (index: number) => boolean;
  onAccept: (index?: number) => boolean;
  onBack: () => boolean;
  onSearch: (query: string) => boolean;
  onSelectTab: (tabId: string) => boolean;
}) {
  const portalRoot = useWebShellPortalRoot();
  const { t } = useI18n();
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const [anchorRect, setAnchorRect] = useState<{
    left: number;
    bottom: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const [themeVars, setThemeVars] = useState<CSSProperties>({});

  // 【補足】選択中の行が見えるよう、必要なときだけスクロールする（block: 'nearest'）。
  useEffect(() => {
    itemRefs.current[menu.selectedIndex]?.scrollIntoView({
      block: 'nearest',
    });
  }, [menu.level, menu.selectedIndex]);

  // 【補足】項目一覧で検索モードになったら検索欄にフォーカスを移す。描画直後はフォーカスできないことが
  // あるため、requestAnimationFrame と setTimeout(0) の両方で試み、クリーンアップで両方取り消す。
  useEffect(() => {
    if (
      menu.level !== 'items' ||
      menu.inputMode !== 'search' ||
      document.activeElement === searchInputRef.current
    ) {
      return;
    }
    const focusSearch = () => searchInputRef.current?.focus();
    const frame = window.requestAnimationFrame(focusSearch);
    const timer = window.setTimeout(focusSearch, 0);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [menu.inputMode, menu.level, menu.selectedProviderId]);

  // 【補足】アンカーの計算済みスタイルからテーマ用 CSS 変数を読み取り、パネルに適用する値として保持する。
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return undefined;

    const computedStyle = getComputedStyle(anchor);
    setThemeVars(
      Object.fromEntries(
        AT_PANEL_THEME_VARS.map((name) => [
          name,
          computedStyle.getPropertyValue(name),
        ]),
      ) as CSSProperties,
    );
  }, [anchorRef]);

  // 【補足】パネルの位置計算。アンカー（入力欄）の上側に、画面からはみ出さないよう配置する。
  // - left: 画面の左右端から余白を残して収まるよう丸める。
  // - bottom: アンカーの上端から 8px 上にパネルの下端を置く（position: fixed 想定の、画面下からの距離）。
  // - maxHeight: アンカーより上の空き（安全領域の上端 safeTop まで）に収まる高さ。最小値・最大 300px。
  // サイズ変更・リサイズ・スクロール（capture: true で全スクロール要素を捕捉）のたびに再計算するが、
  // requestAnimationFrame で 1 フレーム 1 回にまとめ、値が変わらなければ同じオブジェクトを返して再描画を避ける。
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return undefined;
    let frame: number | null = null;

    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect();
      const panelWidth = panelRef.current?.offsetWidth ?? 360;
      const safeTop = readPopoverSafeTop(anchor) ?? 48;
      const maxHeight = Math.max(
        POPOVER_MIN_HEIGHT,
        Math.min(300, rect.top - safeTop - 8),
      );
      const next = {
        left: Math.max(
          compact ? 8 : 12,
          Math.min(
            rect.left + (compact ? 0 : 16),
            window.innerWidth - panelWidth - (compact ? 8 : 12),
          ),
        ),
        bottom: window.innerHeight - rect.top + 8,
        width: rect.width,
        maxHeight,
      };
      setAnchorRect((prev) => {
        if (
          prev &&
          prev.left === next.left &&
          prev.bottom === next.bottom &&
          prev.width === next.width &&
          prev.maxHeight === next.maxHeight
        ) {
          return prev;
        }
        return next;
      });
    };
    const scheduleUpdatePosition = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        updatePosition();
      });
    };

    updatePosition();
    const resizeObserver = new ResizeObserver(scheduleUpdatePosition);
    resizeObserver.observe(anchor);
    window.addEventListener('resize', scheduleUpdatePosition);
    window.addEventListener('scroll', scheduleUpdatePosition, true);
    return () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
      resizeObserver.disconnect();
      window.removeEventListener('resize', scheduleUpdatePosition);
      window.removeEventListener('scroll', scheduleUpdatePosition, true);
    };
  }, [anchorRef, compact, panelRef]);

  // 【補足】表示行の組み立て。階層によって元データが違うので、共通の形に変換する。
  // - categories: プロバイダーごとの行（右端に「›」＝下の階層へ進める印）。
  // - items: 項目ごとの行。ファイルプロバイダーではアップロード以外の説明文を出さない。
  //   ディレクトリと MCP サーバーは下の階層を持つので「›」を付ける。
  // 行に `provider` / `item` のどちらがあるかで、後段の `'item' in row` による種類判定（型の絞り込み）をする。
  const rows =
    menu.level === 'categories'
      ? menu.providers.map((provider) => ({
          id: provider.id,
          label: provider.label,
          labelTitle: provider.textValue,
          description: provider.description,
          trailing: '›',
          provider,
        }))
      : menu.items.map((item) => ({
          id: item.id,
          label: item.label,
          labelTitle: item.label,
          subtitle: item.subtitle,
          description:
            menu.selectedProviderId === FILE_PROVIDER_ID &&
            item.kind !== 'upload'
              ? undefined
              : (item.description ?? item.detail),
          icon: item.icon,
          iconMode: item.iconMode,
          iconColor: item.iconColor,
          iconSpin: item.iconSpin,
          iconTooltip: item.iconTooltip,
          trailing:
            item.kind === 'directory' || item.kind === 'mcp-server' ? '›' : '',
          item,
        }));

  // 【補足】行数が減ったときに、古い行のボタン参照を配列から切り捨てる。
  useEffect(() => {
    itemRefs.current.length = rows.length;
  }, [rows.length]);

  // 【補足】位置がまだ計算されていなければ描画しない（初回の一瞬に変な位置へ出るのを防ぐ）。
  if (!anchorRect) return null;

  // 【補足】ヘッダーのタイトル。MCP リソース一覧のときはサーバー名（表示用に無害化した文字列）、
  // それ以外は選択中プロバイダーのラベル。listboxLabel / activeOptionId はアクセシビリティ属性用。

  const selectedProvider = menu.providers.find(
    (provider) => provider.id === menu.selectedProviderId,
  );
  const panelTitle =
    menu.itemMode === 'mcpResources' && menu.mcpServerName
      ? (sanitizeDisplayText(menu.mcpServerName) ?? '[invalid]')
      : (selectedProvider?.label ?? '');
  const panelTitleText =
    menu.itemMode === 'mcpResources' && menu.mcpServerName
      ? (sanitizeDisplayText(menu.mcpServerName) ?? '[invalid]')
      : (selectedProvider?.textValue ?? '');
  const listboxLabel =
    menu.level === 'items'
      ? (selectedProvider?.textValue ?? t('at.menu'))
      : t('at.menu');
  const listboxId = 'at-mention-listbox';
  const activeOptionId =
    menu.selectedIndex >= 0 && menu.selectedIndex < rows.length
      ? `at-mention-option-${menu.selectedIndex}`
      : undefined;

  // 【補足】描画の要点（JSX 内にはコメントを書けないためここで説明）:
  // - パネル上の mousedown は preventDefault して、入力欄からフォーカスが外れないようにする（検索欄は除く）。
  // - 検索欄のキー操作: IME 変換中（isComposing / keyCode 229）は無視。Escape=戻る、Enter/Tab=確定、
  //   ↑↓=選択移動。stopPropagation で入力欄側のキー処理に伝わらないようにする。
  // - タブが複数ある場合は左右のスクロールボタン付きのタブ列を出す。
  // - プロバイダーが renderItem を持つ場合は独自描画を使い、例外が出たら警告して標準の描画に戻す。
  // - アイコン画像は isSafeImageSrc で安全な URL か確認してから使う（javascript: 等の不正な URL を防ぐ）。
  return createPortal(
    <div className={styles.atPortalLayer} style={themeVars}>
      <div
        ref={panelRef}
        className={styles.atPanel}
        data-at-mention-panel="true"
        data-web-shell-compact-overlay={compact ? '' : undefined}
        style={
          {
            ...themeVars,
            left: anchorRect.left,
            bottom: anchorRect.bottom,
            '--at-anchor-width': `${anchorRect.width}px`,
            '--at-panel-max-height': `${anchorRect.maxHeight}px`,
          } as CSSProperties
        }
        role="region"
        aria-label={listboxLabel}
        onMouseDown={(event) => {
          if (event.target instanceof HTMLInputElement) return;
          event.preventDefault();
        }}
      >
        {menu.level === 'items' && (
          <div className={styles.atPanelHeaderWrap}>
            <div className={styles.atPanelHeader}>
              <button
                type="button"
                className={styles.atBackButton}
                aria-label={t('common.back')}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onBack();
                }}
              >
                ‹
              </button>
              <span className={styles.atPanelTitle} title={panelTitleText}>
                {panelTitle}
              </span>
            </div>
            <input
              ref={searchInputRef}
              className={styles.atSearchInput}
              value={menu.query}
              placeholder={t('common.search')}
              aria-label={t('common.search')}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => onSearch(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                ) {
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onBack();
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  event.stopPropagation();
                  onAccept();
                } else if (
                  event.key === 'Tab' &&
                  !event.shiftKey &&
                  !event.altKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  onAccept();
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (rows.length === 0) return;
                  onSelect(Math.max(0, menu.selectedIndex - 1));
                } else if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (rows.length === 0) return;
                  onSelect(Math.min(rows.length - 1, menu.selectedIndex + 1));
                }
              }}
            />
            {menu.tabs && menu.tabs.length > 0 && (
              <div className={styles.atTabsWrap}>
                <button
                  type="button"
                  className={styles.atTabScrollButton}
                  aria-label="Previous tab"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    scrollTabs(tabsRef.current, 'previous');
                  }}
                >
                  ‹
                </button>
                <div ref={tabsRef} className={styles.atTabs} role="tablist">
                  {menu.tabs.map((tab) => {
                    const selected = tab.id === menu.selectedTabId;
                    const tabText =
                      tab.textValue ??
                      (typeof tab.label === 'string' ? tab.label : tab.id);
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        disabled={tab.disabled}
                        className={`${styles.atTab} ${
                          selected ? styles.atTabActive : ''
                        }`}
                        title={tabText}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onSelectTab(tab.id);
                        }}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className={styles.atTabScrollButton}
                  aria-label="Next tab"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    scrollTabs(tabsRef.current, 'next');
                  }}
                >
                  ›
                </button>
              </div>
            )}
          </div>
        )}
        <div
          id={listboxId}
          className={styles.atList}
          role={rows.length > 0 ? 'listbox' : undefined}
          aria-label={rows.length > 0 ? listboxLabel : undefined}
        >
          {menu.loading && rows.length === 0 ? (
            <div className={styles.atEmpty} role="status" aria-live="polite">
              {t('common.loading')}
            </div>
          ) : rows.length === 0 ? (
            <div className={styles.atEmpty} role="status" aria-live="polite">
              {t('common.noResults')}
            </div>
          ) : (
            rows.map((row, index) => {
              const selected = index === menu.selectedIndex;
              const provider =
                'item' in row
                  ? selectedProvider?.provider
                  : row.provider.provider;
              let customItem: ReactNode | undefined;
              if ('item' in row && provider?.renderItem) {
                try {
                  customItem = provider.renderItem({
                    item: row.item,
                    provider,
                    selected,
                  });
                } catch (error) {
                  console.warn(
                    '[WebShell] at mention item render failed',
                    error,
                  );
                }
              }
              const safeIcon =
                'icon' in row && row.icon && isSafeImageSrc(row.icon)
                  ? row.icon
                  : undefined;
              return (
                <button
                  key={row.id}
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  type="button"
                  id={`at-mention-option-${index}`}
                  role="option"
                  aria-selected={selected}
                  className={`${styles.atItem} ${
                    selected ? styles.atItemActive : ''
                  } ${row.description ? '' : styles.atItemSingleLine}`}
                  style={
                    {
                      '--at-item-main-template': getAtItemMainTemplate(
                        getRowTextValue(row.label, row.labelTitle),
                        'subtitle' in row ? row.subtitle : undefined,
                      ),
                    } as CSSProperties
                  }
                  onMouseEnter={() => onSelect(index)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onAccept(index);
                  }}
                >
                  {customItem ?? (
                    <>
                      <span className={styles.atItemMain}>
                        <span className={styles.atItemLeading}>
                          {'item' in row && row.item.kind === 'upload' ? (
                            <UploadIcon
                              className={styles.atItemUploadIcon}
                              aria-hidden="true"
                            />
                          ) : (
                            'icon' in row &&
                            safeIcon &&
                            (row.iconMode === 'image' ? (
                              <img
                                className={styles.atItemImageIcon}
                                src={safeIcon}
                                title={row.iconTooltip}
                                alt=""
                                aria-hidden="true"
                              />
                            ) : (
                              <span
                                className={`${styles.atItemIcon} ${
                                  row.iconSpin ? styles.atItemIconSpin : ''
                                }`}
                                style={{
                                  ...cssUrlVar('--at-item-icon-url', safeIcon),
                                  color: row.iconColor,
                                }}
                                title={row.iconTooltip}
                                aria-hidden="true"
                              />
                            ))
                          )}
                          <span
                            className={styles.atItemLabel}
                            title={row.labelTitle}
                          >
                            {row.label}
                          </span>
                        </span>
                        {'subtitle' in row && row.subtitle && (
                          <span
                            className={styles.atItemSubtitle}
                            title={row.subtitle}
                          >
                            {row.subtitle}
                          </span>
                        )}
                      </span>
                      {row.description && (
                        <span
                          className={styles.atItemDescription}
                          title={row.description}
                        >
                          {row.description}
                        </span>
                      )}
                    </>
                  )}
                  {row.trailing && (
                    <span className={styles.atItemTrailing} aria-hidden="true">
                      {row.trailing}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>,
    portalRoot ?? document.body,
  );
}

// 【補足】タブ列を左右にスクロールする。表示幅の 75%（最低 96px）ずつ滑らかに動かす。
function scrollTabs(
  element: HTMLDivElement | null,
  direction: 'previous' | 'next',
): void {
  if (!element) return;
  const delta = Math.max(96, element.clientWidth * 0.75);
  element.scrollBy({
    left: direction === 'previous' ? -delta : delta,
    behavior: 'smooth',
  });
}

// 【補足】行の「ラベル／サブタイトル」2 列の CSS grid テンプレートを、文字の表示幅に応じて選ぶ。
// サブタイトルが短ければラベル優先、ラベルが短ければサブタイトルに残りを、両方長ければ 3:2 で分ける。
function getAtItemMainTemplate(
  label: string,
  subtitle: string | undefined,
): string {
  if (!subtitle) return 'minmax(0, 1fr)';
  const labelLength = getDisplayLength(label);
  const subtitleLength = getDisplayLength(subtitle);
  if (subtitleLength <= 12) return 'minmax(0, 1fr) max-content';
  if (labelLength <= 18) return 'max-content minmax(0, 1fr)';
  return 'minmax(0, 3fr) minmax(0, 2fr)';
}

// 【補足】ラベル（ReactNode）から幅計算用の文字列を取り出す。要素の場合は fallback（テキスト値）を使う。
function getRowTextValue(
  label: ReactNode,
  fallback: string | undefined,
): string {
  if (typeof label === 'string') return label;
  if (typeof label === 'number') return String(label);
  return fallback || '';
}

// 【補足】おおよその表示幅。コード 255 を超える文字（日本語・中国語など全角相当）を幅 2 として数える。
function getDisplayLength(value: string): number {
  return Array.from(value).reduce((total, char) => {
    return total + (char.charCodeAt(0) > 255 ? 2 : 1);
  }, 0);
}

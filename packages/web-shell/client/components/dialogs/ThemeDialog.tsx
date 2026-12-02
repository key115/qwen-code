import { useEffect, useRef, useState } from 'react';
import { dp } from './dialogStyles';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { WEB_SHELL_THEMES, type WebShellTheme } from '../../themeContext';

// 【補足】このファイルの役割: Web Shell の配色テーマを選ぶリスト型ダイアログの中身。
// 呼び出し元は packages/web-shell/client/App.tsx（showThemeDialog が true のとき
// DialogShell の中に配置される）。テーマの候補は themeContext.ts の WEB_SHELL_THEMES、
// 表示名と説明文は i18n キー `theme.<id>` / `theme.<id>.desc` から取得する。
// キーボード操作（矢印キーで移動・Enter で確定）は hooks/useListboxKeyboard.ts に任せている。

interface ThemeDialogProps {
  currentTheme: WebShellTheme;
  onSelect: (theme: WebShellTheme) => void;
  onClose: () => void;
}

export function ThemeDialog({
  currentTheme,
  onSelect,
  onClose,
}: ThemeDialogProps) {
  const { t } = useI18n();
  const themes = WEB_SHELL_THEMES.map((id) => ({
    id,
    label: t(`theme.${id}`),
    description: t(`theme.${id}.desc`),
  }));
  // 【補足】selectedIdx はキーボード/マウスのハイライト位置（roving highlight）で、
  // 実際に適用中のテーマ（currentTheme）とは別物。初期値は useState に関数を渡す
  // 遅延初期化（lazy initializer）で、初回レンダー時だけ現在テーマの位置を計算する。
  const [selectedIdx, setSelectedIdx] = useState(() => {
    const idx = themes.findIndex((theme) => theme.id === currentTheme);
    return idx >= 0 ? idx : 0;
  });
  const listRef = useRef<HTMLDivElement>(null);

  // 【補足】確定処理: 指定位置のテーマを親へ通知（onSelect → App.tsx の handleThemeChange）し、
  // ダイアログを閉じる。クリックと Enter キーの両方からここに来る。
  const confirm = (index: number) => {
    const theme = themes[index];
    if (!theme) return;
    onSelect(theme.id);
    onClose();
  };

  // 【補足】keyboardMode はキーボード操作中かどうか。true の間は 'picker-keyboard-only'
  // クラスを付け、マウスホバーの見た目がキーボードのハイライトと競合しないようにする。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: themes.length,
    activeIndex: selectedIdx,
    onActiveIndexChange: setSelectedIdx,
    onConfirm: confirm,
  });

  // 【補足】ハイライト位置が変わるたびに、その要素がリスト内で見える位置までスクロールする。
  // `?.`（オプショナルチェーン）で ref 未設定時は何もしない。`block: 'nearest'` は必要最小限だけ動かす指定。
  useEffect(() => {
    const el = listRef.current?.children[selectedIdx] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  // 【補足】WAI-ARIA の listbox パターン: フォーカスはリスト本体（tabIndex=0）に置いたまま、
  // aria-activedescendant でハイライト中の option の id を支援技術へ伝える。
  // 各 option の aria-selected は「現在適用中のテーマ」を示し、ハイライト位置とは区別している。
  // onMouseMove でハイライトだけ移動し、クリックで確定する。
  return (
    <div
      className={dp(
        'picker-list',
        'picker-list-compact',
        keyboardMode ? 'picker-keyboard-only' : undefined,
      )}
      ref={listRef}
      role="listbox"
      aria-label={t('theme.title')}
      tabIndex={0}
      aria-activedescendant={
        themes.length > 0 ? `theme-opt-${selectedIdx}` : undefined
      }
      data-web-shell-theme-dialog
    >
      {themes.map((theme, index) => {
        const selected = theme.id === currentTheme;
        return (
          <div
            key={theme.id}
            id={`theme-opt-${index}`}
            role="option"
            aria-selected={selected}
            className={dp(
              'picker-item',
              'picker-session-item',
              index === selectedIdx ? 'selected' : undefined,
              selected ? 'dialog-current' : undefined,
            )}
            data-web-shell-theme-option
            data-theme-id={theme.id}
            onClick={() => confirm(index)}
            onMouseMove={() => setSelectedIdx(index)}
          >
            <div className={dp('picker-item-row')}>
              <span className={dp('picker-item-title')}>{theme.label}</span>
            </div>
            <div className={dp('picker-item-meta')}>{theme.description}</div>
          </div>
        );
      })}
    </div>
  );
}

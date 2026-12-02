/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 右クリックコンテキストメニューを、会話表示の上に重ねる絶対配置のボックスとして描画し、
// メニュー表示中のキーボード操作（↑/↓/Enter/Esc）を処理する。
// - ui/layouts/DefaultAppLayout.tsx に常に配置され、ContextMenuContext.tsx の状態に従って表示/非表示が切り替わる。
// - マウス操作は ContentMouseController.tsx が担当し、寸法は contextMenuSize() と一致させる必要がある。
import type React from 'react';
import { useCallback } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { useContextMenu } from './ContextMenuContext.js';

/**
 * Renders the right-click context menu as an absolutely-positioned overlay on
 * top of the transcript. Ink has no z-index; a `position="absolute"` box drawn
 * as a later sibling paints over earlier in-flow content, the overlay mechanism
 * validated for VP mode. Renders nothing while closed, so it costs zero cells
 * in the steady state.
 *
 * The outer guard returns before any keyboard subscription exists, so a closed
 * menu has no provider requirements at all — the inner component (and its
 * `useKeypress`, which needs KeypressProvider) mounts only while open.
 *
 * Keyboard: ↑/↓ move the highlight, Enter executes, Esc closes. Mouse
 * hover / click are handled by {@link ContentMouseController}, which
 * hit-tests with `contextMenuSize` — the border/padding encoded below must
 * stay in sync with that helper.
 *
 * 日本語
 * 右クリックのコンテキストメニューを、会話表示の上に重なる絶対配置のオーバーレイとして描画する。
 * Ink には z-index がないが、後ろの兄弟要素として描かれた `position="absolute"` のボックスは、
 * それより前の通常配置のコンテンツの上に描画される（VP モードで検証済みのオーバーレイ手法）。
 * 閉じている間は何も描画しないので、平常時のセル消費はゼロ。
 *
 * 外側のガードはキーボード購読を作る前に return するため、閉じたメニューはプロバイダーを一切必要としない。
 * 内側のコンポーネント（と KeypressProvider を必要とする `useKeypress`）は開いている間だけマウントされる。
 *
 * キーボード: ↑/↓ でハイライト移動、Enter で実行、Esc で閉じる。マウスのホバー/クリックは
 * {@link ContentMouseController} が処理し、`contextMenuSize` で当たり判定を行う。
 * そのため以下で表現している枠線・パディングは、そのヘルパーと同期させておく必要がある。
 */
export const ContextMenuOverlay: React.FC = () => {
  const { menu } = useContextMenu();
  if (!menu) {
    return null;
  }
  return <ActiveContextMenu />;
};

// 【補足】メニュー表示中だけマウントされる内側コンポーネント。キー入力を購読し、項目一覧を描画する。
const ActiveContextMenu: React.FC = () => {
  const { menu, selectedIndex, closeMenu, setSelectedIndex, executeIndex } =
    useContextMenu();

  const handleKeypress = useCallback(
    (key: Key) => {
      if (!menu) return;
      if (key.name === 'escape') {
        closeMenu();
        return;
      }
      if (key.name === 'up') {
        setSelectedIndex(Math.max(0, selectedIndex - 1));
        return;
      }
      if (key.name === 'down') {
        setSelectedIndex(Math.min(menu.items.length - 1, selectedIndex + 1));
        return;
      }
      if (key.name === 'return') {
        executeIndex(selectedIndex);
        return;
      }
    },
    [menu, selectedIndex, closeMenu, setSelectedIndex, executeIndex],
  );

  useKeypress(handleKeypress, { isActive: menu !== null });

  if (!menu) {
    return null;
  }

  // Pad every row to the longest label: an Ink absolute box only overwrites
  // the cells it paints, so short rows would let the transcript show through
  // the box interior and leave the selection highlight ragged.
  // すべての行を最長ラベルの長さまで埋める: Ink の絶対配置ボックスは自分が描いたセルしか上書きしないので、
  // 短い行があるとボックス内部に下の会話表示が透けて見え、選択ハイライトもギザギザになってしまう。
  // 【補足】selectable={false} の Text はマウスでのテキスト選択対象から除外される。
  const longestLabel = menu.items.reduce(
    (max, item) => Math.max(max, item.label.length),
    0,
  );

  return (
    <Box
      position="absolute"
      top={menu.position.y}
      left={menu.position.x}
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.focused}
      paddingX={0}
    >
      {menu.items.map((item, index) => {
        const selected = index === selectedIndex;
        return (
          <Box key={item.id}>
            <Text
              selectable={false}
              backgroundColor={selected ? theme.text.accent : undefined}
              color={selected ? theme.background.primary : theme.text.primary}
            >
              {` ${item.label.padEnd(longestLabel)} `}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
};

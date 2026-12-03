/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末の背景色（明るい/暗い）を監視し、設定 ui.theme が auto のときに
// 明るいテーマと暗いテーマを自動で切り替えるフック。呼び出し元: ui/AppContainer.tsx の useTerminalTheme(config, requestRender)。
// 端末の背景色は OSC 11 というエスケープシーケンス（ESC ]11;? ESC \）で問い合わせ、端末が
// 「rgb:rrrr/gggg/bbbb」形式で返答する。問い合わせと返答の受け渡しは ui/contexts/TerminalContext.tsx が担い、
// このフックは返答を subscribe で受け取ってテーマを決める。
import { useEffect, useRef } from 'react';
import { parseColor } from '../themes/color-utils.js';
import { themeManager, isAutoThemeSetting } from '../themes/theme-manager.js';
import { useSettings } from '../contexts/SettingsContext.js';
import type { Config } from '@qwen-code/core';
import { useTerminalContext } from '../contexts/TerminalContext.js';

/**
 * Keeps the active theme in sync with the terminal background while
 * `ui.theme` is `auto` (or unset).
 *
 * The resolved theme is applied in memory only. Persisting it — as this hook
 * used to — collapses intent ("follow the terminal") into state ("I am dark"),
 * which is what made two terminals overwrite each other's global `ui.theme`.
 */
// ui.theme が auto または未設定のとき、現在のテーマを端末の背景に合わせる。
// 決めたテーマはメモリ上でだけ適用する。
// 以前のように保存すると「端末に従う」という意図が「暗いテーマである」という状態に置き換わり、二つの端末が互いのグローバル設定を上書きしてしまう。
export function useTerminalTheme(config: Config, requestRender: () => void) {
  const settings = useSettings();
  const { subscribe, unsubscribe, queryTerminalBackground } =
    useTerminalContext();

  // The last theme name we resolved. Deliberately not read back from
  // themeManager.getThemeName(): that masks the active theme with NoColorTheme
  // when NO_COLOR is set, so the comparison would never match and we would
  // re-apply and re-render on every single poll.
  // 前回決定したテーマ名。
  // NO_COLOR が設定されると themeManager.getThemeName() は実際のテーマを NoColorTheme で隠し、比較が常に不一致になって確認のたびに再適用と再描画が起きるため、そこからは読み直さない。
  // 【補足】ref に保存するので、値を更新しても再描画は起きない（比較用の記憶として使うだけ）。
  const appliedThemeRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    // 【補足】ユーザーが自動切り替えを明示的に無効にしていれば何もしない。
    // settings.merged はユーザー設定・ワークスペース設定などを統合した最終的な設定値。
    if (settings.merged.ui.autoThemeSwitching === false) {
      return;
    }

    // Only poll for changes to the terminal background if a terminal background was detected at startup.
    // 起動時に端末の背景を検出できた場合だけ、その後の変化を定期的に調べる。
    if (config.getTerminalBackground() === undefined) {
      return;
    }

    const themeSetting = settings.merged.ui.theme;
    const autoThemePair = settings.merged.ui.autoThemePair;
    const isAuto = isAutoThemeSetting(themeSetting);

    // Seed with the same resolution startup applied, so the first re-resolution
    // has a previous state to apply hysteresis against.
    // 初回の再判定にも明暗切り替えの境界幅を適用できるよう、起動時と同じ解決結果を前回値として渡す。
    appliedThemeRef.current = themeManager.resolveThemeSetting(
      themeSetting,
      config.getTerminalBackground(),
      autoThemePair,
    );

    // A theme the user pinned is never overridden, so there is nothing to poll
    // for. We still subscribe below: a background report triggered elsewhere
    // (opening /theme queries it) must still refresh the cached background that
    // theme blending reads.
    // ユーザーが固定したテーマは上書きしないので定期確認は不要。
    // ただし、/theme を開くなど他の場所から依頼した背景通知でも、混色に使う背景のキャッシュを更新する必要があるため、後続の購読は続ける。
    // 【補足】auto のときだけ、設定された間隔（秒）ごとに背景色を問い合わせる。
    // 問い合わせの結果は戻り値ではなく、下で subscribe したハンドラーに非同期で届く。
    const pollIntervalId = isAuto
      ? setInterval(
          () => {
            void queryTerminalBackground();
          },
          settings.merged.ui.terminalBackgroundPollingInterval * 1000,
        )
      : undefined;

    const handleTerminalBackground = (colorStr: string) => {
      // Parse the response "rgb:rrrr/gggg/bbbb"
      // rgb:rrrr/gggg/bbbb 形式の応答を解析する。
      const match =
        /^rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})$/.exec(
          colorStr,
        );
      if (!match) return;

      // 【補足】各色成分（16 進 1〜4 桁）を #rrggbb 形式に変換する。解析できなければ無視する。
      const hexColor = parseColor(match[1], match[2], match[3]);
      if (!hexColor) return;

      // 【補足】背景色が変わっていれば、Config と themeManager の両方に新しい背景色を記録する
      // （テーマの混色計算などが参照するため）。
      const backgroundChanged = config.getTerminalBackground() !== hexColor;
      if (backgroundChanged) {
        config.setTerminalBackground(hexColor);
        themeManager.setTerminalBackground(hexColor);
      }

      // 【補足】auto の場合は新しい背景色からテーマを決め直す。前回のテーマ（appliedThemeRef.current）を渡すのは、
      // 明暗の境界付近で背景色がわずかに揺れたときにテーマが行ったり来たりしないようにするため
      // （ヒステリシス: 切り替えの閾値に幅を持たせる仕組み）。テーマが変わったら適用して再描画を要求する。
      if (isAuto) {
        const resolved = themeManager.resolveThemeSetting(
          themeSetting,
          hexColor,
          autoThemePair,
          appliedThemeRef.current,
        );
        if (appliedThemeRef.current !== resolved) {
          appliedThemeRef.current = resolved;
          themeManager.setActiveTheme(resolved);
          requestRender();
          return;
        }
      }

      if (backgroundChanged) {
        // The existing theme had its background changed so refresh because
        // there may be existing static UI rendered that relies on the old
        // background color.
        // 既存テーマの背景が変わった。
        // 古い背景色に依存する描画済みの静的 UI があり得るため、表示を更新する。
        requestRender();
      }
    };

    subscribe(handleTerminalBackground);

    // 【補足】設定が変わったりアンマウントされたりしたら、定期問い合わせと購読を解除する。
    return () => {
      if (pollIntervalId !== undefined) {
        clearInterval(pollIntervalId);
      }
      unsubscribe(handleTerminalBackground);
    };
  }, [
    settings.merged.ui.theme,
    settings.merged.ui.autoThemePair,
    settings.merged.ui.autoThemeSwitching,
    settings.merged.ui.terminalBackgroundPollingInterval,
    config,
    subscribe,
    unsubscribe,
    queryTerminalBackground,
    requestRender,
  ]);
}

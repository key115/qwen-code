/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI header banner — visual-parity restore of the ink `AppHeader`/`Header`
 * (ASCII logo + info panel), ported back from the pre-batch
 * `feat/opentui-migrate` implementation that the batched merge dropped.
 *
 * Memoized on visible account, model and theme values, so streaming does not
 * rebuild the banner; resize re-renders without flicker via the erase-free
 * painter. Honours the same custom-banner resolution as ink (hideBanner /
 * customAsciiArt / customBannerTitle / customBannerSubtitle) and suppresses in
 * screen-reader mode.
 *
 * 日本語
 * OpenTUI のヘッダーバナー。ink の `AppHeader`/`Header`（ASCII ロゴ + 情報パネル）と見た目を
 * 揃えるための復元版で、バッチ分割マージで失われた、バッチ化以前の `feat/opentui-migrate` の
 * 実装から移植し直したもの。
 *
 * 表示されるアカウント・モデル・テーマの値でメモ化しているため、ストリーミング中に
 * バナーが作り直されることはない。リサイズ時は、消去を伴わない描画器（erase-free painter）に
 * よりちらつきなく再描画される。ink と同じカスタムバナーの解決規則（hideBanner /
 * customAsciiArt / customBannerTitle / customBannerSubtitle）に従い、スクリーンリーダー
 * モードでは表示しない。
 *
 * 【補足】このファイルの役割: 起動直後に画面上部へ出るロゴ + 情報パネル（タイトル・バージョン・
 * 認証方式 | モデル名・作業ディレクトリ）を描画する。公開しているのは OpenTuiBanner のみで、
 * packages/cli/src/ui/opentui/opentui-app-shell.tsx から `<OpenTuiBanner config settings />`
 * として使われる。端末幅に応じて「ロゴ + パネルの 2 列」か「パネルのみ」を切り替える。
 */

import { useMemo } from 'react';
import { useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core';
import { findProviderByCredentials } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { resolveMetadataKey } from '@qwen-code/qwen-code-core/providers/provider-config.js';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import type { LoadedSettings } from '../../config/settings.js';
import { formatVersionLabel } from '../../utils/version.js';
import { C, GRADIENT, THEME_REVISION } from './theme.js';
import { shortAsciiLogo } from '../components/AsciiArt.js';
import { getAsciiArtWidth, getCachedStringWidth } from '../utils/textUtils.js';
import {
  pickAsciiArtTier,
  resolveCustomBanner,
} from '../utils/customBanner.js';

// 【補足】"#rrggbb" 形式の色文字列と [r, g, b] のタプル（固定長配列型）を相互変換する補助関数。
// `>>` はビットシフト、`& 0xff` で下位 8 ビットを取り出す（Java と同じ演算子）。
function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(rgb: readonly number[]): string {
  return (
    '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
  );
}

/**
 * One line of the wordmark, sampled the way ink samples it. `ink-gradient`
 * wraps ink's `Transform`, which runs `gradient.multiline()` per laid-out
 * line, so each line builds its own `tinygradient.rgb(steps)`: the segments
 * between stops get `round((steps - 1) / segments)` substeps, rebalanced
 * until they sum to `steps - 1`, and each segment then steps from its own
 * start. Sharing one ramp across lines, or lerping on a plain
 * `t = i / (len - 1)`, drifts a unit or two per channel and leaves a shorter
 * line one step short of the last stop.
 *
 * 日本語
 * ワードマーク（ロゴ文字）の 1 行分の色列を、ink と同じ方法でサンプリングする。
 * `ink-gradient` は ink の `Transform` をラップしており、レイアウト後の各行ごとに
 * `gradient.multiline()` を実行するので、行ごとに独自の `tinygradient.rgb(steps)` が作られる。
 * 色の区切り（stop）間の各区間には `round((steps - 1) / segments)` 個のサブステップが割り当てられ、
 * 合計が `steps - 1` になるまで再調整された後、各区間は自分の始点から段階的に進む。
 * 全行で 1 本のランプを共有したり、単純な `t = i / (len - 1)` で線形補間したりすると、
 * チャンネルごとに 1〜2 単位ずれ、短い行では最後の stop に 1 段届かなくなる。
 *
 * 【補足】具体例: stops が 3 色、steps=10 なら segments=2、各区間 round(9/2)=5 → 合計 1+5+5=11
 * で 10 を超えるため、最大の区間を 1 減らして 4+5 にする。戻り値は steps 個の "#rrggbb"。
 */
function lineRamp(stops: string[], steps: number): string[] {
  const rgb = stops.map(hexToRgb);
  const segments = rgb.length - 1;
  const substeps = Array.from({ length: segments }, () =>
    Math.max(1, Math.round((steps - 1) / segments)),
  );
  let total = substeps.reduce((sum, n) => sum + n, 1);
  while (total !== steps) {
    const grow = total < steps;
    const target = grow ? Math.min(...substeps) : Math.max(...substeps);
    substeps[substeps.indexOf(target)] += grow ? 1 : -1;
    total += grow ? 1 : -1;
  }
  const ramp: string[] = [];
  for (let s = 0; s < segments; s++) {
    const from = rgb[s];
    const to = rgb[s + 1];
    const n = substeps[s];
    ramp.push(rgbToHex(from));
    for (let i = 1; i < n; i++) {
      ramp.push(rgbToHex(from.map((v, k) => ((to[k] - v) / n) * i + v)));
    }
  }
  ramp.push(rgbToHex(rgb[segments]));
  return ramp;
}

/** ASCII logo with the active theme's horizontal gradient (ink `ui.gradient`). （現在のテーマの横方向グラデーションで塗った ASCII ロゴ。ink の `ui.gradient` 相当） */
// 【補足】`[...line]` はスプレッド構文で文字列をコードポイント単位の配列に分解する
// （サロゲートペアを壊さない）。1 文字ずつ別の <text> にして、それぞれに色を割り当てる。
function GradientLogo({ logo }: { logo: string }) {
  const stops = GRADIENT;
  const lines = logo.replace(/^\n/, '').split('\n');
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.map((line, li) => {
        const chars = [...line];
        const ramp =
          stops.length >= 2
            ? lineRamp(stops, Math.max(chars.length, stops.length))
            : [];
        return (
          <box key={li} flexDirection="row">
            {chars.map((ch, ci) => (
              <text key={ci} fg={ramp[ci]}>
                {ch}
              </text>
            ))}
          </box>
        );
      })}
    </box>
  );
}

/**
 * Faithful port of the ink `Header`: a single-border info panel with title,
 * optional subtitle/spacer, auth|model(+hint), and directory —
 * laid out two-column (gradient logo + panel) when wide, panel-only when
 * narrow. Same data sources as the original, including the AppHeader
 * custom-banner resolution.
 *
 * 日本語
 * ink の `Header` の忠実な移植。一重枠の情報パネルに、タイトル、任意のサブタイトル/空行、
 * 認証方式|モデル名（+ヒント）、ディレクトリを並べる。幅が広ければ 2 列（グラデーションロゴ
 * + パネル）、狭ければパネルのみで配置する。データの取得元は元の実装と同じで、
 * AppHeader のカスタムバナー解決も含む。
 *
 * 【補足】subscriptionPlan?: 'plus' | 'pro' は文字列リテラルのユニオン型
 * （Java の enum に近いが、実体は単なる文字列）。`?` は省略可能な引数を表す。
 */
function buildBanner(
  config: Config,
  settings: LoadedSettings,
  width: number,
  subscriptionPlan?: 'plus' | 'pro',
) {
  const versionLabel = formatVersionLabel(config.getCliVersion() ?? 'unknown');
  const cg = config.getContentGeneratorConfig();
  const model = config.getModelDisplayName();
  const targetDir = config.getTargetDir();
  // auth label (mirrors AppHeader.getAuthDisplayType)
  // 認証ラベル（AppHeader.getAuthDisplayType と同じ規則）
  // 【補足】baseUrl と API キーの環境変数名から既知プロバイダーを逆引きし、見つかればその
  // 表示名を使う。見つからなければ OAuth / API Key の汎用表記にする。例外時は空にして
  // バナー描画自体は継続する。
  let authLabel = '';
  try {
    if (cg?.authType && cg.authType !== 'qwen-subscription') {
      const matched = findProviderByCredentials(cg.baseUrl, cg.apiKeyEnvKey);
      authLabel =
        (matched && resolveMetadataKey(matched) && matched.label) ||
        (cg.authType === 'qwen-oauth' ? 'Qwen OAuth' : 'API Key');
    }
  } catch {
    authLabel = '';
  }
  const authModelText =
    cg?.authType === 'qwen-subscription'
      ? `${subscriptionPlan ? `Qwen ${subscriptionPlan.charAt(0).toUpperCase() + subscriptionPlan.slice(1)} | ` : ''}[Qwen Subscription] ${model}`
      : authLabel
        ? `${authLabel} | ${model}`
        : model;
  const hint = ' (/model to change)';

  const custom = resolveCustomBanner(settings);
  const containerMarginX = 2;
  const logoGap = 2;
  const infoPanelChromeWidth = 2 + 1 * 2; // border(2) + paddingX(1*2) （枠線 2 桁 + 左右パディング 1×2 桁）
  const minInfoPanelWidth = 40 + infoPanelChromeWidth;
  const available = Math.max(0, width - containerMarginX * 2);
  // ink Header parity: a fitting custom tier wins; custom art that fits
  // nowhere hides the logo column (no silent fallback to the bundled logo —
  // that would undo a white-label deployment on narrow terminals); no custom
  // art falls through to the bundled shortAsciiLogo.
  // ink の Header と同じ挙動: 収まるカスタムロゴの段階（tier）があればそれを優先する。
  // どこにも収まらないカスタムロゴの場合はロゴ列を隠す（同梱ロゴへ黙ってフォールバックしない。
  // そうすると狭い端末でホワイトラベル配布の見た目が崩れてしまうため）。カスタムロゴが
  // 無ければ同梱の shortAsciiLogo を使う。
  // 【補足】`??` は null/undefined のときだけ右辺を使う演算子（Null 合体演算子）。
  // ロゴ列はロゴ幅 + 間隔 + パネル最小幅（44 桁）が available に収まるときだけ表示する。
  const hasCustomArt = Boolean(custom.asciiArt.small || custom.asciiArt.large);
  const customTier = pickAsciiArtTier(
    custom.asciiArt.small,
    custom.asciiArt.large,
    available,
    logoGap,
    minInfoPanelWidth,
    getAsciiArtWidth,
  );
  const displayLogo = customTier ?? (hasCustomArt ? '' : shortAsciiLogo);
  const logoWidth = getAsciiArtWidth(displayLogo);
  const showLogo =
    displayLogo !== '' && available >= logoWidth + logoGap + minInfoPanelWidth;
  const maxInfoPanelWidth = 60;
  const infoPanelWidth = showLogo
    ? Math.min(available - logoWidth - logoGap, maxInfoPanelWidth)
    : available;
  const maxPathLength = Math.max(0, infoPanelWidth - infoPanelChromeWidth);
  const infoPanelContentWidth = Math.max(
    0,
    infoPanelWidth - infoPanelChromeWidth,
  );
  const showModelHint =
    infoPanelContentWidth > 0 &&
    getCachedStringWidth(authModelText + hint) <= infoPanelContentWidth;
  const shortenedPath = shortenPath(
    tildeifyPath(targetDir),
    Math.max(3, maxPathLength),
  );
  // 【補足】モデル名の後ろの「(/model to change)」ヒントは、パネル内容幅に収まるときだけ出す。
  // パスはホームを "~" に置換して中間を省略し、それでも長ければ先頭 maxPathLength 文字だけ残して末尾を切り捨てる。
  const displayPath =
    maxPathLength <= 0
      ? ''
      : shortenedPath.length > maxPathLength
        ? shortenedPath.slice(0, maxPathLength)
        : shortenedPath;

  // 【補足】下の JSX 内の英語コメント「Subscription headers omit the default spacer, while
  // custom subtitles remain.」の訳: サブスクリプション利用時のヘッダーではデフォルトの空行を
  // 省くが、カスタムサブタイトルは表示したままにする。
  const infoPanel = (
    <box
      flexDirection="column"
      borderStyle="single"
      borderColor={C.borderDefault}
      paddingX={1}
      width={infoPanelWidth}
      flexGrow={showLogo ? 0 : 1}
    >
      <box flexDirection="row">
        <text fg={C.accent} attributes={1}>
          {custom.title ?? '>_ Qwen Code'}
        </text>
        <text fg={C.dim}>{` (${versionLabel})`}</text>
      </box>
      {/* Subscription headers omit the default spacer, while custom subtitles remain. */}
      {custom.subtitle ? (
        <text fg={C.dim}>{custom.subtitle}</text>
      ) : cg?.authType === 'qwen-subscription' ? null : (
        <text> </text>
      )}
      <box flexDirection="row">
        <text fg={C.dim}>{authModelText}</text>
        {showModelHint && <text fg={C.dim}>{hint}</text>}
      </box>
      <text fg={C.dim}>{displayPath}</text>
    </box>
  );

  if (!showLogo) {
    return (
      <box
        marginLeft={containerMarginX}
        marginRight={containerMarginX}
        flexShrink={0}
      >
        {infoPanel}
      </box>
    );
  }
  return (
    <box
      flexDirection="row"
      alignItems="center"
      marginLeft={containerMarginX}
      marginRight={containerMarginX}
      flexShrink={0}
    >
      <GradientLogo logo={displayLogo} />
      <box width={logoGap} />
      {infoPanel}
    </box>
  );
}

export interface OpenTuiBannerProps {
  config: Config;
  settings: LoadedSettings;
}

/**
 * Renders the banner and subscription usage tip with their visibility settings.
 * Memoized on its inputs so streaming does not rebuild the banner.
 *
 * 日本語
 * 表示設定に従ってバナー（とサブスクリプション利用量のヒント）を描画する。
 * 入力値でメモ化しているので、ストリーミング中にバナーが作り直されることはない。
 *
 * 【補足】useMemo は依存配列の値が前回と同じ（Object.is で比較）なら前回の計算結果を
 * 再利用する React フック。モデル名や認証方式の変化、端末幅の変化、テーマ変更
 * （THEME_REVISION）があったときだけ buildBanner を再実行する。
 */
export function OpenTuiBanner({ config, settings }: OpenTuiBannerProps) {
  const { width } = useTerminalDimensions();
  const showBanner =
    !config.getScreenReader() && !settings.merged.ui?.hideBanner;
  const generatorConfig = config.getContentGeneratorConfig();
  const model = config.getModelDisplayName();
  const subscriptionPlan =
    generatorConfig?.authType === 'qwen-subscription'
      ? config.getSubscriptionPlan()
      : undefined;
  const banner = useMemo(
    () =>
      showBanner
        ? buildBanner(config, settings, width, subscriptionPlan)
        : null,
    // The palette is mutated in place and `settings` keeps its identity when
    // `/theme` writes it, so the revision is the only dep that sees a repaint.
    // パレットはその場で書き換えられ、`/theme` が書き込んでも `settings` は同一参照のままなので、
    // 再描画の必要を検知できる依存値はテーマのリビジョンだけである。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      showBanner,
      config,
      settings,
      width,
      THEME_REVISION,
      generatorConfig?.authType,
      generatorConfig?.baseUrl,
      generatorConfig?.apiKeyEnvKey,
      model,
      subscriptionPlan,
    ],
  );
  return banner;
}

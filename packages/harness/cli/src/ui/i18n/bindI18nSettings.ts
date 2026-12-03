/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  normalizeUiLanguagePreference,
  resolveUiLocale,
  type I18nService,
  type UiLocale,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: ユーザー設定（settings.json の ui.language）を I18nService に反映し、
// 設定が変わるたびに自動で再反映されるよう購読する。
// 呼び出し元: packages/harness/cli/src/interactiveCli.tsx（起動時に一度、および useLayoutEffect で
// プロジェクト切り替え後の設定に結び付け直す）。

// 【補足】bindI18nSettings のオプション。
// - systemLocale: OS から取得した UI 言語（locale.ts の detectSystemUiLocale()）。ui.language が
//   "auto" のときの判定材料になる。
// - forcedLocale: 設定を無視して強制するロケール。interactiveCli.tsx ではセッション連携
//   （hasSessionBinding）時に 'en' を強制している。
// - dynamicContentEnabled: 動的に更新される翻訳コンテンツ（モデル説明文など）を有効にするか（既定 true）。
//   interactiveCli.tsx ではセッション連携時に false にしている。この CLI 内では値をサービスへ
//   渡すだけで、【推測】実際に参照するのは製品版の I18nService 実装側。
export interface I18nSettingsOptions {
  systemLocale?: string;
  forcedLocale?: UiLocale;
  dynamicContentEnabled?: boolean;
}

/** Bind before mounting UI; the service never reads React or SettingsContext. */
// UI のマウント前に関連付ける。
// サービスは React や SettingsContext を参照しない。
export function bindI18nSettings(
  service: I18nService,
  settings: LoadedSettings,
  options: I18nSettingsOptions = {},
): () => void {
  // 【補足】処理の流れ:
  //   1. 最新の設定スナップショットから ui.language（'auto' | 'en' | 'zh-CN' | 未設定 | 不正値）を読む
  //   2. preference（ユーザーが選んだ値）と locale（実際に使う言語）を決めて service.configureUi() へ渡す
  //      - preference は不正値なら 'en' に正規化
  //      - locale は 'auto' なら systemLocale → 環境変数 LC_ALL/LANG 等 → Intl の順で解決
  //      - forcedLocale があれば ?? により両方ともそれが優先される
  //   3. settings.subscribe で設定変更のたびに update を再実行し、最初の 1 回は即時実行する
  // 戻り値は購読解除関数（呼ぶと以後の設定変更を反映しなくなる）。
  const update = () => {
    const raw = settings.getSnapshot().merged.ui?.language;
    service.configureUi({
      preference: options.forcedLocale ?? normalizeUiLanguagePreference(raw),
      locale:
        options.forcedLocale ??
        resolveUiLocale(raw, process.env, options.systemLocale),
      dynamicContentEnabled: options.dynamicContentEnabled ?? true,
    });
  };
  const stop = settings.subscribe(update);
  update();
  return stop;
}

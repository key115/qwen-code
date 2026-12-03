/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みテーマ「ANSI Light」の定義。
// 16 進カラーではなく 'blue' 'cyan' などの ANSI 色名だけを使うため、
// 24bit カラー非対応の端末でも端末側の配色設定に従って表示される。
// theme-manager.ts（ThemeManager）が import して選択可能なテーマ一覧に登録する。
// Theme コンストラクター（../../theme.ts）の引数は順に
// 「テーマ名・種別（'ansi'）・highlight.js 用の色対応表・基本パレット（ColorsTheme）」。
import { ansiTheme, Theme } from '../../theme.js';

// 【補足】第 3 引数はコードブロックの構文ハイライト（highlight.js）用。
// キーは highlight.js がトークンに付ける CSS クラス名（hljs-keyword など）で、
// 値の color が Ink（端末 UI ライブラリ）で使える色名に変換される。
// color: '' は「色を付けず端末の既定色のまま」という意味。
export const ANSILight: Theme = new Theme(
  'ANSI Light',
  'ansi',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: '',
      color: '',
    },
    'hljs-keyword': {
      color: 'blue',
    },
    'hljs-literal': {
      color: 'blue',
    },
    'hljs-symbol': {
      color: 'blue',
    },
    'hljs-name': {
      color: 'blue',
    },
    'hljs-link': {
      color: 'blue',
    },
    'hljs-built_in': {
      color: 'cyan',
    },
    'hljs-type': {
      color: 'cyan',
    },
    'hljs-number': {
      color: 'green',
    },
    'hljs-class': {
      color: 'green',
    },
    'hljs-string': {
      color: 'red',
    },
    'hljs-meta-string': {
      color: 'red',
    },
    'hljs-regexp': {
      color: 'magenta',
    },
    'hljs-template-tag': {
      color: 'magenta',
    },
    'hljs-subst': {
      color: '',
    },
    'hljs-function': {
      color: '',
    },
    'hljs-title': {
      color: '',
    },
    'hljs-params': {
      color: '',
    },
    'hljs-formula': {
      color: '',
    },
    'hljs-comment': {
      color: 'gray',
    },
    'hljs-quote': {
      color: 'gray',
    },
    'hljs-doctag': {
      color: 'gray',
    },
    'hljs-meta': {
      color: 'gray',
    },
    'hljs-meta-keyword': {
      color: 'gray',
    },
    'hljs-tag': {
      color: 'gray',
    },
    'hljs-variable': {
      color: 'magenta',
    },
    'hljs-template-variable': {
      color: 'magenta',
    },
    'hljs-attr': {
      color: 'blue',
    },
    'hljs-attribute': {
      color: 'blue',
    },
    'hljs-builtin-name': {
      color: 'blue',
    },
    'hljs-section': {
      color: 'yellow',
    },
    'hljs-bullet': {
      color: 'yellow',
    },
    'hljs-selector-tag': {
      color: 'yellow',
    },
    'hljs-selector-id': {
      color: 'yellow',
    },
    'hljs-selector-class': {
      color: 'yellow',
    },
    'hljs-selector-attr': {
      color: 'yellow',
    },
    'hljs-selector-pseudo': {
      color: 'yellow',
    },
  },
  // 【補足】最後の引数（基本パレット）は共通の ansiTheme をスプレッド構文
  // （{ ...obj }、Java でいうコピーして一部上書き）で複製し、LightBlue だけ 'blue' に差し替えている。
  // 第 5 引数（SemanticColors）を省略しているので、意味ごとの色は Theme コンストラクターがパレットから自動導出する。
  { ...ansiTheme, LightBlue: 'blue' },
);

// 【補足】このファイルの役割: 英語以外の翻訳カタログの読み込み方法を定義する（通常の対話用ビルド版）。
// - eagerCatalogs: 起動時から使えるカタログ。通常ビルドでは空で、英語（EN）は client/i18n.tsx 側で直接登録される。
// - lazyCatalogs: 言語選択時に動的 import（`import()`、別チャンクとして遅延ダウンロード）するローダー関数の表。
// client/i18n.tsx の loadLanguage() が lazyCatalogs.get(language) を呼び、結果をキャッシュする。
// transcript ビルドでは vite.lib.config.ts により i18n-catalogs.eager.ts（全言語を静的同梱）に差し替えられる。
// 【補足】`() => Promise<Messages>` は「呼ぶと Messages を非同期に返す関数」の型。
// Java の Supplier<CompletableFuture<Messages>> に近い。
import type { Messages, WebShellLanguage } from './i18n.js';

export const eagerCatalogs = new Map<WebShellLanguage, Messages>();

export const lazyCatalogs = new Map<WebShellLanguage, () => Promise<Messages>>([
  ['zh-CN', () => import('./i18n-zh-cn.js').then(({ ZH }) => ZH)],
  ['zh-TW', () => import('./i18n-zh-tw.js').then(({ ZH_TW }) => ZH_TW)],
  ['ru', () => import('./i18n-ru.js').then(({ RU }) => RU)],
]);

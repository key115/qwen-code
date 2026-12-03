// 【補足】このファイルの役割: 翻訳カタログ（言語ごとのメッセージ辞書）を「起動時に同梱（eager）」する版。
// 通常ビルドで使われる i18n-catalogs.ts の差し替え先で、vite.lib.config.ts の TRANSCRIPT_STUBS により
// transcript ビルド（`--mode transcript`、エクスポートされる読み取り専用 HTML）でのみ使われる。
// 【推測】単一ファイルの HTML では動的 import（別チャンクの遅延読み込み）が使えないため、全言語を静的 import する。
// なお transcript ビルドでは i18n-ru-part*.ts や i18n-zh-tw.ts も空スタブに差し替わるので、
// ここで同梱される RU / ZH_TW は実質的に一部のキーのみになる。
// 利用側: client/i18n.tsx の `new Map(eagerCatalogs)` と `lazyCatalogs.get(language)`（loadLanguage()）。
import type { Messages, WebShellLanguage } from './i18n.js';
import { RU } from './i18n-ru.js';
import { ZH } from './i18n-zh-cn.js';
import { ZH_TW } from './i18n-zh-tw.js';

export const eagerCatalogs = new Map<WebShellLanguage, Messages>([
  ['zh-CN', ZH],
  ['zh-TW', ZH_TW],
  ['ru', RU],
]);

export const lazyCatalogs = new Map<
  WebShellLanguage,
  () => Promise<Messages>
>();

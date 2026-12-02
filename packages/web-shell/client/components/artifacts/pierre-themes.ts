// 【補足】このファイルの役割: @pierre/diffs 内部の shared_highlighter.js / themeResolution.js が
// import する '@pierre/theming/themes' の代替モジュール。pierre-build.ts の pierreResources() プラグインが
// 解決先をこのファイルに差し替える。本来のモジュールは多数のテーマを抱えるため、
// pierre-resources.ts で同梱した GitHub ライト/ダークのテーマだけを返すよう縮小している。
import { bundledThemes } from './pierre-resources';

// （内部用）Pierre 独自テーマは使わないので、空配列を返すだけのダミー。
/** @internal */
export const pierreThemes = { getThemes: () => [] };
// （内部用）テーマ名から Shiki テーマの遅延ローダーを返す。同梱していない名前なら undefined。
// 【補足】Object.hasOwn で自前のプロパティかを確認し、'toString' 等のプロトタイプ由来の名前を弾く。
// `name as keyof typeof bundledThemes` は、確認済みの文字列をキー型として扱うための型アサーション。
/** @internal */
export const shikiThemes = {
  getTheme(name: string) {
    if (!Object.hasOwn(bundledThemes, name)) return undefined;
    const load = bundledThemes[name as keyof typeof bundledThemes];
    return { name, load };
  },
};

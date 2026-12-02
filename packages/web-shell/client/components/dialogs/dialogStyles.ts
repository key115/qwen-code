// 【補足】このファイルの役割: ダイアログ共通スタイル（DialogPrimitives.module.css）の
// クラス名を組み立てるヘルパー dp() を提供する。CSS Modules ではクラス名がビルド時に
// ハッシュ付きの一意な名前へ変換されるため、`styles['picker-item']` のように対応表から
// 引く必要がある。dp() はそれを可変長引数でまとめて行う小さなユーティリティ。
// ThemeDialog.tsx / SessionRow.tsx / ToolsDialog.tsx など dialogs 配下の多数の
// コンポーネントから `className={dp('picker-item', cond ? 'selected' : undefined)}` の形で使われる。
import styles from './DialogPrimitives.module.css';

// 【補足】引数の型 `keyof typeof styles | false | null | undefined` は
// 「CSS Module に実在するクラス名のキー」か「偽値」のユニオン型（union type）。
// 存在しないクラス名を渡すとコンパイルエラーになり、条件付きクラス
// （`cond && 'name'` や `cond ? 'name' : undefined`）も書けるようにしている。
// 処理手順:
//   1. 偽値を除外する（filter の `name is keyof typeof styles` は型ガード（type guard）で、
//      以降の要素型を偽値を含まない型へ絞り込む。Java にはない TypeScript 固有の仕組み）。
//   2. キーを CSS Modules の実クラス名へ変換する。
//   3. 対応表に無かった（undefined）ものを除外し、空白区切りで連結する。
export function dp(
  ...names: Array<keyof typeof styles | false | null | undefined>
): string {
  return names
    .filter((name): name is keyof typeof styles => Boolean(name))
    .map((name) => styles[name])
    .filter(Boolean)
    .join(' ');
}

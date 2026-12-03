// 【補足】このファイルの役割: Live Host の表示テーマ（system / light / dark）の型と判定関数を定義する。
// main/theme-store.ts（テーマの永続化）、main/index.ts（IPC で受け取った値の検証）、
// renderer 側の画面（host-api.ts / subagents-api.ts の state 型経由）から参照される。

// 【補足】`as const` を付けると配列が readonly のリテラル型タプル
// readonly ['system', 'light', 'dark'] になり、要素を型として取り出せる。
export const LIVE_THEMES = ['system', 'light', 'dark'] as const;
// 【補足】(typeof LIVE_THEMES)[number] は配列要素の型のユニオン 'system' | 'light' | 'dark' を得る定石。
// Java の enum に相当するが、実行時の値は単なる文字列。
export type LiveTheme = (typeof LIVE_THEMES)[number];
// 【補足】ResolvedTheme は 'system' を OS 設定に解決した後の実際のテーマ（light か dark のみ）。
export type ResolvedTheme = 'light' | 'dark';
// 【補足】型ガード（type guard）。戻り値型 `value is LiveTheme` により、true を返した分岐内では
// value が LiveTheme 型として扱われる。永続化ファイルや IPC から来た unknown 値の検証に使う
// （main/theme-store.ts、main/index.ts から呼ばれる）。
export function isLiveTheme(value: unknown): value is LiveTheme {
  return value === 'system' || value === 'light' || value === 'dark';
}

// 【補足】このファイルの役割: HookStatistics.tsx のトランスクリプト用ビルド向け差し替え版（スタブ）。
// vite.lib.config.ts の TRANSCRIPT_STUBS で `--mode transcript` ビルド時に本体の代わりに使われる。
// 読み取り専用トランスクリプト（`/export html` 等）ではフック統計を表示しないため、何も描画しない
// （null を返す）コンポーネントにして、本体が依存するコードをバンドルから外している。
// 呼び出し元（./AssistantMessage.tsx、../MessageItem.tsx）は本体と同じ名前・props で import できる。
import type { HookStatisticsTurn } from './hook-statistics-context';

// 【補足】引数名の先頭 `_` は「未使用だが型シグネチャを本体と揃えるために受け取る」ことを示す慣習。
// React コンポーネントが null を返すと何も描画されない。
export function HookStatistics(_props: { turn: HookStatisticsTurn }) {
  return null;
}

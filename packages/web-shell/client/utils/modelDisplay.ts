// 【補足】このファイルの役割: モデル ID を UI 表示用の短い名前に変換する。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx、components/ChatEditor.tsx、
// components/dialogs/ScheduledTasksDialog.tsx（モデル選択や表示ラベル）。

// 【補足】末尾の丸括弧部分（例: "qwen3-coder(openai)" の "(openai)"）を取り除く。
// 末尾にあり、かつ内部に括弧を含まない 1 組だけが対象。
// 【推測】括弧部分は認証方式やプロバイダー名などの補助情報で、表示上は不要なため。
export function getModelDisplayName(modelId: string): string {
  return modelId.replace(/\([^()]+\)$/, '');
}

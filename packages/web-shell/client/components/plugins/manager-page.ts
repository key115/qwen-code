// 【補足】このファイルの役割: 管理ページ（拡張機能 / MCP / スキル / エージェント）が
// PluginManagerPage.tsx のタブ内に「埋め込み」表示されるときの連携インターフェースを定義する。
// - PluginManagerPage.tsx が値を生成し、ExtensionsManagerPage / McpManagerPage / SkillsManagerPage /
//   AgentsManagerPage が `embedded` prop として受け取る。
// - 型だけのファイルなので、利用側は `import type` で読み込む（実行時には消える）。
export interface EmbeddedManagerPage {
  // 【補足】一覧（ルート）へ戻す要求。親は詳細表示を閉じ、子ページを再マウントする。
  onRoot: () => void;
  // 【補足】子ページが詳細画面を開いた/閉じたことを親へ通知する。親はその間タブヘッダーを隠す。
  onDetailChange: (open: boolean) => void;
  // 【補足】チャット画面へ戻る操作（任意）。`?` 付きプロパティは省略可能で、未指定なら戻るボタンを出さない。
  onBack?: () => void;
}

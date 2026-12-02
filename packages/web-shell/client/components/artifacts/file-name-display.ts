// 【補足】このファイルの役割: ファイル名を画面表示用に安全な文字列へ整形する小さなユーティリティ。
// WorkspaceFileBrowser.tsx（ワークスペースのファイルブラウザー）から呼ばれる。
// 見えない文字や表示を偽装できる文字を含むファイル名（例: 右から左への上書き文字で拡張子を偽る）を
// そのまま表示すると利用者を騙せるため、表示前に除去する。
import { sanitizeInsertText } from '../../hooks/useAtMentionSources';

// 【補足】処理は 2 段階:
// 1. 正規表現で Unicode の書式制御文字（\p{Cf}）と既定で無視される文字（\p{Default_Ignorable_Code_Point}、
//    ゼロ幅文字・異体字セレクタ等）を削除する。`u` フラグは Unicode プロパティエスケープを有効にする。
// 2. hooks/useAtMentionSources.ts の sanitizeInsertText() で ANSI エスケープ・双方向制御文字・
//    その他の危険な文字を除去する。結果が空なら '[invalid]' 等の代替表示になる。
export function formatFileName(name: string): string {
  return sanitizeInsertText(
    name.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ''),
  );
}

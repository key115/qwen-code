// 【補足】このファイルの役割: ユーザーがプロンプト（入力欄）に添付する画像・ファイルの型定義。
// ChatEditor.tsx / hooks/useComposerCore.ts / hooks/useQueuedPrompts.ts などの入力系から参照され、
// 送信時に daemon へ渡す添付データの形を揃える。実行コードは持たない型だけのモジュール。
// 【補足】data は Base64 などでエンコードされた画像本体、media_type は MIME タイプ（例: image/png）。
export interface PromptImage {
  data: string;
  media_type: string;
}

// 【補足】添付ファイル。中身はバイナリ（data: Blob）かテキスト（text）のどちらかで持つ（両方 optional）。
// attachmentId は【推測】サーバー側へアップロード済みの添付を参照する ID。
export interface PromptFile {
  name: string;
  media_type: string;
  data?: Blob;
  text?: string;
  size?: number;
  attachmentId?: string;
}

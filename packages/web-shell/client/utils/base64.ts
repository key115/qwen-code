// 【補足】このファイルの役割: Base64 文字列をブラウザの Blob（バイナリデータのかたまり）に変換する。
// サーバーから Base64 で届いた画像・ファイルを、ダウンロードやプレビュー用の
// オブジェクト URL（URL.createObjectURL）にする前段で使う。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx。

// 【補足】手順:
// 1. atob() で Base64 を「1 文字 = 1 バイト」のバイナリ文字列に戻す。
// 2. 各文字の文字コード（0〜255）を Uint8Array（Java の byte[] に相当）に詰める。
// 3. MIME タイプ（例: "image/png"）を付けて Blob を作る。
export function base64ToBlob(data: string, mimeType: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

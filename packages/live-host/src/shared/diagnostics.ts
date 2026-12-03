// 【補足】このファイルの役割: Live Host（macOS 向け Electron 製の音声・ショートカット常駐アプリ）の
// 診断ログ（diagnostics）を有効にするかを判定する小さな共通関数を提供する。
// メインプロセス（src/main/index.ts の diagnosticsEnabled）とプリロード（src/preload/index.ts）の
// 両方から呼ばれるため、Node/Electron 依存を持たない shared/ に置かれている。
// 有効になると main/index.ts の writeLiveDiagnostic() が JSON Lines を標準エラーに出力する。

// 【補足】次のいずれかで診断モードを有効にする:
//   1. 環境変数 QWEN_LIVE_DIAGNOSTICS=1
//   2. 起動引数 --live-debug または --qwen-live-debug
// argv/environment を引数で受け取るのは、process に直接触れずテストしやすくするため【推測】。
// readonly string[] / Readonly<Record<...>> は TypeScript の読み取り専用型で、
// 関数内で配列やオブジェクトを書き換えないことを型で保証する（Java の Collections.unmodifiableList に近い）。
export function isLiveHostDiagnosticsEnabled(
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    environment['QWEN_LIVE_DIAGNOSTICS'] === '1' ||
    argv.includes('--live-debug') ||
    argv.includes('--qwen-live-debug')
  );
}

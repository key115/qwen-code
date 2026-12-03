import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { ActionableError } from './robot';

// 【補足】このファイルの役割: mobile-mcp の入力検証ユーティリティ。モデル（LLM）から渡された値を
// シェルコマンドやファイル書き込みに使う前に検査し、コマンドインジェクションや任意パスへの書き込みを防ぐ。
//   - validatePackageName / validateLocale: ./android.ts、./ios.ts、./iphone-simulator.ts のアプリ起動・終了で使用。
//   - validateFileExtension / validateOutputPath: ./server.ts のスクリーンショット保存・画面録画・UI ダンプ・adb pull で使用。
// 検査に失敗すると ActionableError（モデルが直して再試行できる種類のエラー）を投げる。

// 【補足】パッケージ名/Bundle ID が英数字・ドット・アンダースコアのみかを確認する。
// adb shell などのコマンド引数に埋め込まれるため、空白や ; などのシェル記号を拒否する目的。
export function validatePackageName(packageName: string): void {
  if (!/^[a-zA-Z0-9._]+$/.test(packageName)) {
    throw new ActionableError(`Invalid package name: "${packageName}"`);
  }
}

// 【補足】ロケール指定（例: "fr-FR,en-GB"）が英数字・カンマ・ハイフン・空白のみかを確認する。
export function validateLocale(locale: string): void {
  if (!/^[a-zA-Z0-9,\- ]+$/.test(locale)) {
    throw new ActionableError(`Invalid locale: "${locale}"`);
  }
}

// 【補足】ファイル出力を許可するルートディレクトリ一覧（OS の一時ディレクトリとカレントディレクトリ）。
function getAllowedRoots(): string[] {
  const roots = [os.tmpdir(), process.cwd()];

  // macOS /tmp is a symlink to /private/tmp, add both to be safe
  // macOS の /tmp は /private/tmp へのシンボリックリンクなので、念のため両方を追加する
  if (process.platform === 'darwin') {
    roots.push('/tmp');
    roots.push('/private/tmp');
  }

  return roots.map((r) => path.resolve(r));
}

// 【補足】filePath が root の「配下」にあるかを判定する。path.relative() の結果で判断する:
//   - '' → root 自身（ファイルの書き込み先としては不可なので false）
//   - 絶対パス → 別ドライブなど root と無関係（Windows で起こる）
//   - '..' で始まる → root の外側
// 【注意】'..foo' のような名前のファイルも startsWith('..') で外側扱いになる（安全側に倒れる）。
function isPathUnderRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath);
  if (relative === '') {
    return false;
  }

  if (path.isAbsolute(relative)) {
    return false;
  }

  if (relative.startsWith('..')) {
    return false;
  }

  return true;
}

// 【補足】拡張子（大文字小文字を無視）が許可リストに含まれるかを確認する。toolName はエラーメッセージ用。
export function validateFileExtension(
  filePath: string,
  allowedExtensions: string[],
  toolName: string,
): void {
  const ext = path.extname(filePath).toLowerCase();
  if (!allowedExtensions.includes(ext)) {
    throw new ActionableError(
      `${toolName} requires a ${allowedExtensions.join(', ')} file extension, got: "${ext || '(none)'}"`,
    );
  }
}

// 【補足】親ディレクトリのシンボリックリンクを実体パスに解決する（ファイル自体はまだ存在しないことがあるため、
// ディレクトリ部分だけ realpath する）。許可ディレクトリ内のシンボリックリンク経由で外へ書き込む抜け道を塞ぐ。
// ディレクトリが存在しない等で realpath に失敗したら、解決前の絶対パスをそのまま使う。
function resolveWithSymlinks(filePath: string): string {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const filename = path.basename(resolved);

  try {
    return path.join(fs.realpathSync(dir), filename);
  } catch {
    return resolved;
  }
}

// 【補足】出力先パスが許可ルート配下かを検証する。Windows はパスの大文字小文字を区別しないので小文字化して比較する。
// 呼び出し元: ./server.ts の mobile_save_screenshot、mobile_start_screen_recording、mobile_ui_dump、mobile_adb_pull。
export function validateOutputPath(filePath: string): void {
  const resolved = resolveWithSymlinks(filePath);
  const allowedRoots = getAllowedRoots();
  const isWindows = process.platform === 'win32';

  const isAllowed = allowedRoots.some((root) => {
    if (isWindows) {
      return isPathUnderRoot(resolved.toLowerCase(), root.toLowerCase());
    }

    return isPathUnderRoot(resolved, root);
  });

  if (!isAllowed) {
    const dir = path.dirname(resolved);
    throw new ActionableError(
      `"${dir}" is not in the list of allowed directories. Allowed directories include the current directory and the temp directory on this host.`,
    );
  }
}

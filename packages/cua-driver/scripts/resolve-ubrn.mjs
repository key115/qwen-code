// 【補足】このファイルの役割: 開発依存パッケージ uniffi-bindgen-react-native（UBRN）のインストール先ディレクトリを探し、
// バージョンが typescript/package.json に固定された値と一致することを確認して返す。
// 呼び出し元: build-node-runtime.mjs（ランタイムのソース取得）と generate-uniffi-bindings.mjs（生成ツールの場所）。
// 処理の流れ:
//   1. createRequire で typescript パッケージを起点とした require を作り、Node のモジュール解決でエントリーファイルを探す
//      （pnpm のシンボリックリンク構成でも正しい場所が見つかる）。
//   2. そのディレクトリから親へ順にさかのぼり、name が uniffi-bindgen-react-native の package.json を探す（パッケージのルート）。
//   3. バージョンが期待値と違えばエラー、見つからなければ「pnpm install を実行せよ」というエラー。
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function resolveUbrn(typescriptRoot) {
  const require = createRequire(join(typescriptRoot, 'package.json'));
  let root = dirname(require.resolve('uniffi-bindgen-react-native'));
  const expected = JSON.parse(readFileSync(join(typescriptRoot, 'package.json'), 'utf8')).devDependencies['uniffi-bindgen-react-native'];
  while (dirname(root) !== root) {
    const manifest = join(root, 'package.json');
    if (existsSync(manifest)) {
      const metadata = JSON.parse(readFileSync(manifest, 'utf8'));
      if (metadata.name === 'uniffi-bindgen-react-native') {
        if (metadata.version !== expected) throw new Error(`UBRN version mismatch: expected ${expected}, found ${metadata.version}`);
        return root;
      }
    }
    root = dirname(root);
  }
  throw new Error('Pinned UBRN source not found; run corepack pnpm install at the repository root.');
}

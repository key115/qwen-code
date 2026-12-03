import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { normalizePath, type Plugin } from 'vite';

// 【補足】このファイルの役割: 差分表示ライブラリ @pierre/diffs が内部で使う
// シンタックスハイライター shiki とテーマ定義を、Web Shell 用の軽量版に差し替える Vite プラグイン
// pierreResources() を定義する。
// - 呼び出し元: packages/web-shell/vite.config.ts、vite.lib.config.ts、vitest.config.ts。
// - 差し替え先: client/components/artifacts/pierre-highlighter.ts と pierre-themes.ts。
// - さらにビルド時に、差し替えたハイライター関連モジュールの合計サイズが 4 MiB を超えたら
//   ビルドを失敗させる「サイズ予算（budget）」チェックも行う。
const require = createRequire(import.meta.url);

export function pierreResources(): Plugin {
  // 【補足】shiki/* から shiki-files/* へリダイレクトしたモジュールの解決済みパス。
  // generateBundle でサイズ計測の対象に含めるために記録しておく。
  const redirectedModules = new Set<string>();
  return {
    name: 'web-shell-pierre-resources',
    enforce: 'pre',
    // 【補足】@pierre/diffs 内部からの import だけを対象に、次の 3 通りを差し替える。
    // 1. 'shiki' 本体 → 自前の pierre-highlighter.ts（必要な言語だけ持つ軽量版）
    // 2. 'shiki/xxx' → 'shiki-files/xxx'（別パッケージの同等ファイル）
    // 3. shared_highlighter.js / themeResolution.js からの '@pierre/theming/themes' → pierre-themes.ts
    // それ以外は undefined を返し、Vite の通常の解決に任せる。
    resolveId(source, importer) {
      if (!importer || !normalizePath(importer).includes('/@pierre/diffs/'))
        return undefined;
      if (source === 'shiki')
        return resolve(
          __dirname,
          'client/components/artifacts/pierre-highlighter.ts',
        );
      if (source.startsWith('shiki/')) {
        const id = require.resolve(source.replace('shiki/', 'shiki-files/'));
        redirectedModules.add(id);
        return id;
      }
      if (
        source === '@pierre/theming/themes' &&
        /\/(?:shared_highlighter|themeResolution)\.js(?:[?#].*)?$/.test(
          normalizePath(importer),
        )
      )
        return resolve(
          __dirname,
          'client/components/artifacts/pierre-themes.ts',
        );
      return undefined;
    },
    // 【補足】バンドル出力直前に呼ばれるフック。手順:
    // 1. 差し替えたハイライター/テーマモジュールを起点に、静的・動的 import を再帰的にたどって
    //    関連モジュール ID を resources に集める（visit）。
    // 2. @pierre/diffs がバンドルされているのに起点が見つからなければ、差し替えが効いていないのでエラー。
    // 3. 各チャンク内の該当モジュールの描画後サイズ（renderedLength）を合計し、4 MiB 超ならエラー。
    generateBundle(_options, bundle) {
      const resources = new Set<string>();
      let pierreBundled = false;
      const visit = (id: string) => {
        if (resources.has(id)) return;
        resources.add(id);
        const module = this.getModuleInfo(id);
        for (const dependency of [
          ...(module?.importedIds ?? []),
          ...(module?.dynamicallyImportedIds ?? []),
        ])
          visit(dependency);
      };
      for (const id of this.getModuleIds()) {
        const normalized = normalizePath(id);
        if (normalized.includes('/@pierre/diffs/')) pierreBundled = true;
        if (/\/pierre-(?:highlighter|themes)\.ts$/.test(normalized)) visit(id);
      }
      if (pierreBundled && resources.size === 0)
        this.error(
          '@pierre/diffs is bundled but no Pierre highlighter resource module resolved',
        );
      for (const id of redirectedModules) visit(id);
      // Shared chunks can also contain unrelated application code.
      // 共有チャンクには無関係なアプリケーションコードも含まれうる。
      // 【補足】そのためチャンク全体のサイズではなく、resources に属するモジュール分だけを数える。
      const bytes = Object.values(bundle).reduce((size, item) => {
        if (item.type !== 'chunk') return size;
        return (
          size +
          Object.entries(item.modules).reduce(
            (total, [id, module]) =>
              total + (resources.has(id) ? module.renderedLength : 0),
            0,
          )
        );
      }, 0);
      if (bytes > 4 * 1024 * 1024)
        this.error(
          `Pierre highlighter exceeds the 4 MiB budget: ${bytes} bytes`,
        );
      this.info(
        `Pierre highlighter resources: ${bytes} rendered module bytes (4 MiB budget)`,
      );
    },
  };
}

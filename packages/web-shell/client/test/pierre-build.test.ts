import { expect, it } from 'vitest';
import { pierreResources } from '../../pierre-build';

// 【補足】このファイルの役割: packages/web-shell/pierre-build.ts の Vite/Rollup プラグイン pierreResources() を検証する。
// このプラグインは diff 表示ライブラリ @pierre/diffs が内部で読み込む構文ハイライター shiki とテーマを、
// Web Shell 側で用意した軽量版（client/components/artifacts/pierre-highlighter.ts / pierre-themes.ts）に
// 差し替え（resolveId フック）、さらにビルド成果物中のハイライター関連モジュールの合計サイズが
// 4 MiB 以内かを検査する（generateBundle フック）。vitest.config.ts / vite の設定でも plugins に登録されている。
// 【補足】テストではプラグインのフック関数を Reflect.apply で直接呼び出し、`this`（Rollup のプラグイン
// コンテキスト）を最小限のスタブ（getModuleIds / getModuleInfo / error / info）で差し込んでいる。

// 【補足】差し替えが @pierre/diffs からの import に限定されること、開発サーバーが付ける `?v=...` や `#...` の
// クエリ/フラグメント付きの importer パスや Windows 形式のパスでも判定できること、
// 自前のコード（client/code-highlighter.ts）からの shiki import は差し替えないことを検証する。
it('redirects only Pierre imports, including development query strings', () => {
  const { resolveId } = pierreResources();
  if (typeof resolveId !== 'function') throw new Error('Missing resolver');
  const resolve = (source: string, importer?: string) =>
    Reflect.apply(resolveId, undefined, [source, importer, {}]);
  for (const suffix of ['', '?v=cold-cache', '?v=cache#fragment']) {
    expect(
      resolve(
        'shiki',
        `/repo/node_modules/@pierre/diffs/dist/index.js${suffix}`,
      ),
    ).toMatch(/pierre-highlighter\.ts$/);
    for (const file of ['shared_highlighter', 'themeResolution']) {
      expect(
        resolve(
          '@pierre/theming/themes',
          `/repo/node_modules/@pierre/diffs/dist/highlighter/${file}.js${suffix}`,
        ),
      ).toMatch(/pierre-themes\.ts$/);
    }
  }
  expect(
    resolve(
      'shiki',
      'C:/repo/node_modules/@pierre/diffs/dist/index.js?v=cache',
    ),
  ).toMatch(/pierre-highlighter\.ts$/);
  // Rollup calls resolveId without an importer for entry modules.
  // Rollup はエントリモジュールに対しては importer なしで resolveId を呼ぶ。
  // 【補足】importer が無い場合は undefined（＝差し替えず通常の解決に任せる）を返すことを確認している。
  expect(resolve('shiki')).toBeUndefined();
  expect(resolve('shiki', '/repo/client/code-highlighter.ts')).toBeUndefined();
  for (const subpath of ['wasm', 'core', 'engine/javascript', 'textmate']) {
    expect(
      resolve(
        `shiki/${subpath}`,
        '/repo/node_modules/@pierre/diffs/dist/highlighter/shared_highlighter.js',
      ),
    ).toContain('shiki-files');
    expect(
      resolve(`shiki/${subpath}`, '/repo/client/code-highlighter.ts'),
    ).toBeUndefined();
  }
  expect(
    resolve(
      '@pierre/theming/themes',
      '/repo/node_modules/@pierre/diffs/dist/highlighter/registerCustomTheme.js',
    ),
  ).toBeUndefined();
});

// 【補足】サイズ予算の検査を検証する。ハイライターのエントリから静的 import（importedIds）と
// 動的 import（dynamicallyImportedIds）の両方をたどった子孫モジュール（文法・テーマ）を合算すること、
// 循環参照（grammar → entry）でも無限ループしないこと、resolveId で差し替えた shiki-files のモジュールも
// 計上すること、そして @pierre/diffs がバンドルされているのにハイライターのアダプターが無ければ
// ビルドエラーにすることを確認する。
it('counts static and lazy descendants and requires an adapter for Pierre', () => {
  const entry = '/repo/client/components/artifacts/pierre-highlighter.ts';
  const resources = '/repo/client/components/artifacts/pierre-resources.ts';
  const grammar = '/repo/node_modules/shiki-files/langs/typescript.mjs';
  const theme = '/repo/node_modules/shiki-files/themes/github-light.mjs';
  const pierre = '/repo/node_modules/@pierre/diffs/dist/index.js';
  const graph: Record<
    string,
    { importedIds: string[]; dynamicallyImportedIds: string[] }
  > = {
    [entry]: { importedIds: [resources], dynamicallyImportedIds: [] },
    [resources]: { importedIds: [theme], dynamicallyImportedIds: [grammar] },
    [grammar]: { importedIds: [entry], dynamicallyImportedIds: [] },
    [theme]: { importedIds: [], dynamicallyImportedIds: [] },
  };
  const check = (
    ids: string[],
    grammarBytes = 100,
    themeBytes = 100,
    redirectedBytes = 0,
  ) => {
    // resolveId and generateBundle must run on one plugin instance:
    // redirectedModules is populated by resolveId and read by generateBundle.
    // resolveId と generateBundle は同じプラグインインスタンス上で実行しなければならない:
    // redirectedModules は resolveId が書き込み、generateBundle が読み取るため。
    const plugin = pierreResources();
    const { resolveId, generateBundle } = plugin;
    if (typeof resolveId !== 'function' || typeof generateBundle !== 'function')
      throw new Error('Missing hooks');
    const modules: Record<string, { renderedLength: number }> = {
      [grammar]: { renderedLength: grammarBytes },
      [theme]: { renderedLength: themeBytes },
    };
    if (redirectedBytes > 0) {
      const redirected = Reflect.apply(resolveId, undefined, [
        'shiki/wasm',
        pierre,
        {},
      ]);
      if (typeof redirected !== 'string') throw new Error('Missing redirect');
      // The redirected id is absent from the graph, so the stub's
      // getModuleInfo returns undefined for it, exercising the
      // module?.importedIds ?? [] tolerance.
      //
      // 日本語
      // 差し替え後の id はモジュールグラフに存在しないので、スタブの getModuleInfo はそれに対して
      // undefined を返す。これにより `module?.importedIds ?? []` の許容処理（undefined でも落ちない）を通す。
      modules[redirected] = { renderedLength: redirectedBytes };
    }
    Reflect.apply(
      generateBundle,
      {
        getModuleIds: () => ids,
        getModuleInfo: (id: string) => graph[id],
        error: (message: string) => {
          throw new Error(message);
        },
        info: () => {},
      },
      [
        {},
        {
          entry: {
            type: 'chunk',
            modules: { [entry]: { renderedLength: 100 } },
          },
          lazy: {
            type: 'chunk',
            modules,
          },
        },
        false,
      ],
    );
  };
  // 【補足】check の引数は (バンドル内モジュール id, 文法サイズ, テーマサイズ, 差し替えモジュールのサイズ)。
  // どれか 1 つでも 4 MiB に達すれば予算超過、pierre だけでハイライターが無ければアダプター欠如のエラー、
  // pierre を含まないビルド（transcript.ts のみ）なら何も検査しない、という期待値を並べている。
  expect(() => check([entry, pierre])).not.toThrow();
  expect(() => check([entry, pierre], 4 * 1024 * 1024)).toThrow('4 MiB budget');
  expect(() => check([entry, pierre], 100, 4 * 1024 * 1024)).toThrow(
    '4 MiB budget',
  );
  expect(() => check([entry, pierre], 100, 100, 100)).not.toThrow();
  expect(() => check([entry, pierre], 100, 100, 4 * 1024 * 1024)).toThrow(
    '4 MiB budget',
  );
  expect(() => check([pierre])).toThrow('no Pierre highlighter resource');
  expect(() => check(['/repo/client/transcript.ts'])).not.toThrow();
});

// 【補足】共有チャンクにはアプリ本体（App.tsx 等）のコードも同居しうる。チャンク全体のサイズ（5 MiB の code）や
// 無関係なモジュールではなく、ハイライター資源モジュールの renderedLength だけを数えることを検証する。
it('budgets resource modules without counting unrelated shared chunk code', () => {
  const { generateBundle } = pierreResources();
  if (typeof generateBundle !== 'function')
    throw new Error('Missing budget check');
  const entry = '/repo/client/components/artifacts/pierre-highlighter.ts';
  const check = (resourceBytes: number) =>
    Reflect.apply(
      generateBundle,
      {
        getModuleIds: () => [entry],
        getModuleInfo: () => ({ importedIds: [], dynamicallyImportedIds: [] }),
        error: (message: string) => {
          throw new Error(message);
        },
        info: () => {},
      },
      [
        {},
        {
          shared: {
            type: 'chunk',
            code: 'x'.repeat(5 * 1024 * 1024),
            modules: {
              [entry]: { renderedLength: resourceBytes },
              '/repo/client/App.tsx': { renderedLength: 5 * 1024 * 1024 },
            },
          },
          // A real build emits assets next to chunks; they carry no modules.
          // 実際のビルドではチャンクの横にアセット（画像等）も出力されるが、アセットは modules を持たない。
          'favicon.png': { type: 'asset' },
        },
        false,
      ],
    );
  expect(() => check(100)).not.toThrow();
  expect(() => check(4 * 1024 * 1024 + 1)).toThrow('4 MiB budget');
});

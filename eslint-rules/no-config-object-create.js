// 【補足】このファイルの役割: 独自 ESLint ルール `qwen-code/no-config-object-create` の実装。
// Config クラス（packages/core/src/config/config.ts）を import しているファイルで
// `Object.create(...)` を呼ぶことを禁止し、Config の派生は deriveConfig()
// （同 config.ts）などの専用ファクトリーに一本化させる。
// - 登録先: リポジトリ直下の eslint.config.js（packages/core/src/**/*.ts が対象。
//   config.ts 自身とテスト・生成ファイルは除外）。
// - テスト: scripts/tests/no-config-object-create.test.js / no-config-object-create-config.test.js
// 【補足】なぜ禁止するか: Object.create(base) はプロトタイプ委譲で「base を親に持つ新オブジェクト」を
// 作る JavaScript の機能（Java の継承とは異なり、インスタンス単位で親を指定できる）。
// これを各所で自由に使うと、サンドボックスの作業ディレクトリ検査など deriveConfig() が
// 行う安全確認を素通りした Config が作れてしまうため、生成経路を一か所に限定している。

// 【補足】import 宣言（ImportDeclaration ノード）が `.../config/config.js` から
// 名前付き import `{ Config }` を取り込んでいるかを判定する。
// `import { Config as C }` のような別名でも imported.name は 'Config' なので検出される。
function importsConfig(node) {
  return (
    typeof node.source.value === 'string' &&
    node.source.value.endsWith('/config/config.js') &&
    node.specifiers.some(
      (specifier) =>
        specifier.type === 'ImportSpecifier' &&
        specifier.imported.type === 'Identifier' &&
        specifier.imported.name === 'Config',
    )
  );
}

// 【補足】呼び出し式（CallExpression ノード）が `Object.create(x)` かを判定する。
// - `Object['create']` のような計算プロパティ（computed）は対象外。
// - `Object.create(null)`（プロトタイプを持たない素の辞書オブジェクト作成）は
//   Config と無関係な一般的イディオムなので除外する。
// - 引数が Config かどうかまでは見ない（静的解析では型が分からないため）。
//   そのため Config を import しているファイルでは null 以外の Object.create がすべて報告される。
function isObjectCreate(node) {
  return (
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'Object' &&
    node.callee.property.type === 'Identifier' &&
    node.callee.property.name === 'create' &&
    !(node.arguments[0]?.type === 'Literal' && node.arguments[0].value === null)
  );
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require Config prototype derivation to go through deriveConfig.',
    },
    schema: [],
    messages: {
      useDeriveConfig:
        'Do not derive Config with Object.create(). Use deriveConfig() or a specialized Config factory.',
    },
  },

  // 【補足】ESLint は create() が返すオブジェクトのキー（AST ノード型名）ごとに
  // コールバックを呼ぶ（ビジター（visitor）パターン）。
  // 処理の流れ:
  //   1. ファイルを走査しながら Config の import 有無を記録し、Object.create 呼び出しを集める。
  //   2. ファイル末尾（'Program:exit'）で、Config を import していた場合だけまとめて報告する。
  // import 文はファイル内のどこにあってもよいので、走査完了まで判定を遅らせている。
  create(context) {
    let hasConfigImport = false;
    const objectCreateCalls = [];

    return {
      ImportDeclaration(node) {
        if (importsConfig(node)) hasConfigImport = true;
      },
      CallExpression(node) {
        if (isObjectCreate(node)) objectCreateCalls.push(node);
      },
      'Program:exit'() {
        if (!hasConfigImport) return;
        for (const node of objectCreateCalls) {
          context.report({ node, messageId: 'useDeriveConfig' });
        }
      },
    };
  },
};

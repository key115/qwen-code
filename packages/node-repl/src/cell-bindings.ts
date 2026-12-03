/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type Parser from 'web-tree-sitter';

// 【補足】このファイルの役割: node_repl の「セル（1 回の js ツール呼び出しで渡されるコード）」を書き換えるための
// 編集（BindingEdit）を、tree-sitter の構文木から計算する補助モジュール。
// 永続 REPL では各セルが別々の ES モジュールとして実行されるため、前のセルで宣言した変数（previous）を
// 次のセルから読み書きしても元の束縛に反映されるよう、参照を共有の参照オブジェクト経由に置き換える。
// 呼び出し元: cell-transform.ts の prepareNodeReplCell()。テストは cell-transform.test.ts や
// node-repl.semantics.test.ts 等で間接的に行われる。

// 【補足】`import type` は型情報だけを読み込み、実行時の JavaScript には残らない（Java の import と違い、
// 値と型の import を区別する）。

type Node = Parser.SyntaxNode;
// 【補足】ソース文字列に対する 1 件の置換。[start, end) を text に置き換える（start === end なら挿入）。
export interface BindingEdit {
  start: number;
  end: number;
  text: string;
}

// 【補足】新しい関数スコープを作るノード種別。var の巻き上げ（hoisting）や参照解決の走査はここで区切る。
const FUNCTIONS = new Set([
  'function_declaration',
  'function_expression',
  'generator_function',
  'generator_function_declaration',
  'arrow_function',
  'method_definition',
]);

// 【補足】識別子中の Unicode エスケープ（\u0061 や \u{61}）を実際の文字に戻す。
// `\u0061` と `a` は JavaScript では同じ識別子なので、名前の比較前に正規化する。
function decoded(text: string): string {
  return text.replace(
    /\\u(?:\{([0-9A-Fa-f]+)\}|([0-9A-Fa-f]{4}))/g,
    (_match, braced: string | undefined, fixed: string | undefined) =>
      String.fromCodePoint(Number.parseInt(braced ?? fixed!, 16)),
  );
}

// 【補足】分割代入パターン（{ a, b: c = 1, ...rest } や [x, y] など）や仮引数リストを再帰的にたどり、
// 束縛される識別子ノードごとに accept を呼ぶ。
function pattern(node: Node, accept: (node: Node) => void): void {
  switch (node.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      accept(node);
      break;
    case 'assignment_pattern':
    case 'object_assignment_pattern': {
      const left = node.childForFieldName('left');
      if (left) pattern(left, accept);
      break;
    }
    case 'pair_pattern': {
      const value = node.childForFieldName('value');
      if (value) pattern(value, accept);
      break;
    }
    case 'formal_parameters':
    case 'array_pattern':
    case 'object_pattern':
    case 'rest_pattern':
      for (const child of node.namedChildren) pattern(child, accept);
      break;
    default:
      break;
  }
}

function names(node: Node | null): string[] {
  const result: string[] = [];
  if (node) pattern(node, (item) => result.push(decoded(item.text)));
  return result;
}

// 【補足】((x)) のような括弧を外した中身のノードを返す（括弧内のコメントは無視）。
function unparenthesized(node: Node | null): Node | null {
  while (node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  return node;
}

// 【補足】前のセルから引き継いだ名前（previous）を、このセルで `var` により再宣言している箇所を書き換える。
// 例（tmp は prefix から作る一時名）:
//   var a = expr;          →  var a, tmp = (a = expr);
//   for (var k in o) body  →  for (var tmp in o) {var k; (k = tmp); body}
// 書き換え後の `a = ...` / `k = ...` の a・k は「宣言」ではなく「参照」になるため、後段の
// carriedReferenceEdits によって共有の参照オブジェクトへの代入に変換され、前のセルの束縛に値が書き戻される。
// 関数の内側（別スコープ）は対象外。privateNames は生成した一時名で、永続化対象の束縛から除外される。
export function carriedVarEdits(
  root: Node,
  previous: ReadonlySet<string>,
  prefix: string,
): { edits: BindingEdit[]; privateNames: string[] } {
  const edits: BindingEdit[] = [];
  const privateNames: string[] = [];
  const temporary = () => {
    const name = `${prefix}var_${privateNames.length}`;
    privateNames.push(name);
    return name;
  };
  const visit = (node: Node) => {
    if (FUNCTIONS.has(node.type) || node.type === 'class_static_block') return;
    if (
      node.type === 'variable_declarator' &&
      node.parent?.type === 'variable_declaration'
    ) {
      const target = node.childForFieldName('name')!;
      const value = node.childForFieldName('value');
      const declared = names(target);
      if (value && declared.some((name) => previous.has(name))) {
        edits.push({
          start: target.startIndex,
          end: target.endIndex,
          text: `${declared.join(', ')}, ${temporary()}`,
        });
        edits.push({
          start: value.startIndex,
          end: value.startIndex,
          text: `(${target.text} = `,
        });
        edits.push({ start: value.endIndex, end: value.endIndex, text: ')' });
      }
    }
    if (
      node.type === 'for_in_statement' &&
      node.childForFieldName('kind')?.text === 'var'
    ) {
      const target = node.childForFieldName('left')!;
      const declared = names(target);
      if (declared.some((name) => previous.has(name))) {
        const temp = temporary();
        const body = node.childForFieldName('body')!;
        edits.push({
          start: target.startIndex,
          end: target.endIndex,
          text: temp,
        });
        edits.push({
          start: body.startIndex,
          end: body.startIndex,
          text: `{var ${declared.join(', ')}; (${target.text} = ${temp});`,
        });
        edits.push({ start: body.endIndex, end: body.endIndex, text: '}' });
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return { edits, privateNames };
}

// 【補足】前のセルから引き継いだ名前への参照を `namespace["name"].value` に書き換える編集を返す。
// 処理の流れ:
// 1. index(): 構文木を走査し、宣言位置の識別子（declarations）と、各ノードが作るスコープで
//    ローカルに宣言される名前（scopes）を集める（関数の引数・本体での巻き上げ、ブロックの let/const/class、
//    for の初期化子、catch 引数など）。
// 2. visit(): 上位スコープから受け継いだ「シャドーイング（同名のローカル変数で隠す）されている名前」を
//    追跡しながら、隠されていない previous の名前への参照だけを書き換える。
// 書き換え時の細かな配慮:
// - `delete x`（修飾なし識別子の削除）は strict mode では構文エラーなので、書き換え前に SyntaxError を投げる
//   （書き換えるとプロパティ削除として通ってしまうため）。
// - 無名関数/クラスを代入する場合は `({["x"]: fn})["x"]` で包み、関数名の推論（fn.name === "x"）を保つ。
// - ショートハンドプロパティ `{x}` は `{["x"]: 参照}` に展開する。
// - 呼び出し `x()` は `(0, 参照)()` にして、this が参照オブジェクトにならないようにする。
export function carriedReferenceEdits(
  root: Node,
  previous: ReadonlySet<string>,
  namespace: string,
): BindingEdit[] {
  const declarations = new Set<number>();
  const scopes = new Map<number, Set<string>>();
  const declare = (node: Node | null) => {
    if (node) pattern(node, (item) => declarations.add(item.id));
  };
  const addScope = (node: Node | null, values: Iterable<string>) => {
    if (!node) return;
    const scope = scopes.get(node.id) ?? new Set<string>();
    for (const name of values) scope.add(name);
    scopes.set(node.id, scope);
  };
  // 【補足】ブロック直下の文が宣言するブロックスコープの名前（let/const、関数宣言、クラス宣言）。
  const lexicalNames = (node: Node): string[] => {
    if (node.type === 'lexical_declaration') {
      return node.namedChildren.flatMap((child) =>
        names(child.childForFieldName('name')),
      );
    }
    if (
      [
        'function_declaration',
        'generator_function_declaration',
        'class_declaration',
      ].includes(node.type)
    ) {
      return names(node.childForFieldName('name'));
    }
    return [];
  };
  // 【補足】関数本体などで var が巻き上げられる名前。入れ子の関数の内側までは見ない。
  const hoistedNames = (node: Node): string[] => {
    if (FUNCTIONS.has(node.type) || node.type === 'class_static_block')
      return [];
    if (node.type === 'variable_declaration') {
      return node.namedChildren.flatMap((child) =>
        names(child.childForFieldName('name')),
      );
    }
    const own =
      node.type === 'for_in_statement' &&
      node.childForFieldName('kind')?.text === 'var'
        ? names(node.childForFieldName('left'))
        : [];
    return [...own, ...node.namedChildren.flatMap(hoistedNames)];
  };
  const index = (node: Node) => {
    if (node.type === 'variable_declarator')
      declare(node.childForFieldName('name'));
    if (FUNCTIONS.has(node.type)) {
      const parameter =
        node.childForFieldName('parameters') ??
        node.childForFieldName('parameter');
      const body = node.childForFieldName('body');
      const ownName =
        node.type === 'method_definition'
          ? null
          : node.childForFieldName('name');
      declare(ownName);
      declare(parameter);
      const local = [...names(parameter), ...names(ownName)];
      addScope(parameter, local);
      addScope(body, [...local, ...(body ? hoistedNames(body) : [])]);
    }
    if (node.type === 'class_declaration' || node.type === 'class') {
      declare(node.childForFieldName('name'));
      addScope(node, names(node.childForFieldName('name')));
    }
    if (node.type === 'statement_block' || node.type === 'switch_body') {
      const items =
        node.type === 'switch_body'
          ? node.namedChildren.flatMap((child) => child.namedChildren)
          : node.namedChildren;
      addScope(node, items.flatMap(lexicalNames));
    }
    if (node.type === 'class_static_block') {
      for (const child of node.namedChildren)
        addScope(node, hoistedNames(child));
    }
    if (node.type === 'for_statement') {
      const initializer = node.childForFieldName('initializer');
      if (initializer) addScope(node, lexicalNames(initializer));
    }
    if (node.type === 'for_in_statement') {
      const kind = node.childForFieldName('kind');
      const left = node.childForFieldName('left');
      if (kind) declare(left);
      if (kind && kind.text !== 'var') addScope(node, names(left));
    }
    if (node.type === 'catch_clause') {
      const parameter = node.childForFieldName('parameter');
      declare(parameter);
      addScope(node, names(parameter));
    }
    for (const child of node.namedChildren) index(child);
  };
  index(root);
  const edits: BindingEdit[] = [];
  // 【補足】inherited は親スコープまでで隠されている名前の集合。子に下りるときに自ノードのスコープを足していく。
  const visit = (node: Node, inherited: ReadonlySet<string>) => {
    if (
      node.type === 'unary_expression' &&
      node.childForFieldName('operator')?.text === 'delete'
    ) {
      const argument = unparenthesized(node.childForFieldName('argument'));
      if (argument?.type === 'identifier')
        throw new SyntaxError(
          'Delete of an unqualified identifier in strict mode.',
        );
    }
    const own = scopes.get(node.id);
    const shadowed = own ? new Set([...inherited, ...own]) : inherited;
    if (
      [
        'identifier',
        'shorthand_property_identifier',
        'shorthand_property_identifier_pattern',
      ].includes(node.type) &&
      !declarations.has(node.id) &&
      node.parent?.type !== 'export_specifier'
    ) {
      const name = decoded(node.text);
      if (previous.has(name) && !shadowed.has(name)) {
        let target = node;
        while (target.parent?.type === 'parenthesized_expression')
          target = target.parent;
        const assignment = target.parent;
        const operator = assignment?.childForFieldName('operator')?.text;
        if (
          assignment &&
          assignment.childForFieldName('left')?.id === target.id &&
          ([
            'assignment_expression',
            'assignment_pattern',
            'object_assignment_pattern',
          ].includes(assignment.type) ||
            (assignment.type === 'augmented_assignment_expression' &&
              ['||=', '&&=', '??='].includes(operator ?? '')))
        ) {
          const right = assignment.childForFieldName('right');
          const definition = unparenthesized(right);
          if (
            right &&
            definition &&
            [
              'arrow_function',
              'function_expression',
              'generator_function',
              'class',
            ].includes(definition.type) &&
            !definition.childForFieldName('name')
          ) {
            edits.push({
              start: right.startIndex,
              end: right.startIndex,
              text: `({[${JSON.stringify(name)}]:`,
            });
            edits.push({
              start: right.endIndex,
              end: right.endIndex,
              text: `})[${JSON.stringify(name)}]`,
            });
          }
        }
        let text = `${namespace}[${JSON.stringify(name)}].value`;
        if (node.type.startsWith('shorthand_'))
          text = `[${JSON.stringify(name)}]: ${text}`;
        let callee = node;
        while (callee.parent?.type === 'parenthesized_expression')
          callee = callee.parent;
        if (
          callee.parent?.type === 'call_expression' &&
          callee.parent.childForFieldName('function')?.id === callee.id
        )
          text = `(0, ${text})`;
        edits.push({ start: node.startIndex, end: node.endIndex, text });
      }
    }
    for (const child of node.namedChildren) visit(child, shadowed);
  };
  visit(root, new Set());
  return edits;
}

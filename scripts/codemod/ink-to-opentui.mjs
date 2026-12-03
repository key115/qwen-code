#!/usr/bin/env node
//
// ink-to-opentui.mjs — conservative ink -> opentui JSX codemod (pure Node).
//
// - Dry-run by default: prints a per-file change plan, writes nothing.
// - With --apply, writes changed files in place.
// - Renames <Box>/<Text> to <box>/<text>.
// - Moves known style props into style={{...}} and merges them into an
//   existing plain-object style attribute when present.
// - Anything that cannot be judged safely is reported as MANUAL and left
//   unchanged (per tag, or for the whole file).
//
// 日本語
// ink-to-opentui.mjs — ink の JSX を opentui の JSX へ書き換える保守的なコードモッド（純粋な Node 実装）。
//
// - 既定はドライラン: ファイルごとの変更計画を表示するだけで何も書き込まない。
// - --apply を付けると、変更のあるファイルをその場で書き換える。
// - <Box>/<Text> を <box>/<text> に名前変更する。
// - 既知のスタイル系 props を style={{...}} に移し、既に素のオブジェクトの style 属性があれば
//   そこへマージする。
// - 安全に判断できないものはすべて MANUAL（手動対応）として報告し、変更しない
//   （タグ単位、またはファイル全体で）。
//
// 【補足】このファイルの役割: CLI の TUI（端末 UI）を ink（React の端末向けレンダラー）から
// OpenTUI へ移行するための一回限りの補助ツール。本番コードからは使われず、開発者が
// `node scripts/codemod/ink-to-opentui.mjs [--apply] <ファイルかディレクトリ>` で手動実行する。
// テスト: scripts/codemod/codemod.test.mjs（transformSource() を直接検証）。
// 仕組みの全体像:
//  1. buildMask(): 文字列・テンプレート本文・コメント・正規表現リテラルを「コードではない」と印付けする
//     （TypeScript パーサを使わず、文字単位の簡易字句解析で済ませている）
//  2. transformSource(): コード部分の `<Box` / `<Text` と閉じタグを探し、parseOpenTag() で属性を解析
//  3. 開きタグと閉じタグをスタックで対応付け、タグごとに planStyleCollection() で style への移動計画を作る
//  4. 編集箇所（開始・終了位置と置換文字列）を位置順に並べ、元のソースに一括適用する

import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 【補足】名前変更の対応表（ink のコンポーネント名 → opentui の組み込み要素名）。
const TAGS = { Box: 'box', Text: 'text' };

// 【補足】style={{...}} に集約する対象の props 名。これ以外の props はそのまま残す。
const STYLE_PROPS = new Set([
  'flexDirection',
  'padding',
  'margin',
  'gap',
  'justifyContent',
  'alignItems',
  'borderStyle',
  'borderColor',
  'backgroundColor',
  'width',
  'height',
  'flexGrow',
  'flexShrink',
]);

// 【補足】ディレクトリ走査時に入らないディレクトリ（依存物・ビルド成果物など）。
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
]);

const IDENT = /[A-Za-z0-9_$]/;
const IDENT_START = /[A-Za-z_$]/;
const isIdentStart = (c) => c !== undefined && IDENT_START.test(c);

// 【補足】文字位置 idx が何行目か（1 始まり）を返す。MANUAL 報告の行番号表示に使う。
function lineOf(src, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < src.length; i++) {
    if (src[i] === '\n') line++;
  }
  return line;
}

// Builds a code mask over the source: code[i] === 1 means real code,
// 0 means string/template body/comment. comment[i] === 1 marks comments.
// Template literal interpolations are treated as code.
//
// 日本語
// ソース全体に対する「コードマスク」を作る: code[i] === 1 は実際のコード、
// 0 は文字列・テンプレートの本文・コメントを意味する。comment[i] === 1 はコメントの印。
// テンプレートリテラルの埋め込み式（${...}）はコードとして扱う。
// 【補足】Uint8Array は 0/1 フラグを詰めた軽量な配列（Java の byte[] に相当）。
// 文字列中の "<Box" やコメント中のタグを誤って書き換えないために、この後の処理はすべて
// code[i] が 1 の位置だけを対象にする。
function buildMask(src) {
  const n = src.length;
  const code = new Uint8Array(n).fill(1);
  const comment = new Uint8Array(n);
  let i = 0;
  let lastCodeChar = '';
  let wordBuf = '';

  // '<' and '>' are deliberately absent: in JSX-bearing sources a '/' right
  // after a closing tag (`</View> ... /`) or an opening bracket would start
  // scanRegex, mask past the tag, and swallow everything up to the next
  // stray '/'. A regex literal after a comparison operator (`a < /re/`) is
  // not a shape real code writes.
  //
  // 日本語
  // '<' と '>' は意図的に含めていない: JSX を含むソースでは、閉じタグの直後の '/'（`</View> ... /`）や
  // 開き括弧の直後の '/' が scanRegex を開始させ、タグを越えてマスクし、次の迷子の '/' まで
  // すべて飲み込んでしまうため。比較演算子の後の正規表現リテラル（`a < /re/`）は
  // 実際のコードが書く形ではない。
  // 【補足】'/' が「割り算」か「正規表現の始まり」かは直前の文字で決まる（JS 字句解析の有名な難所）。
  // この集合の文字の直後なら正規表現とみなす。
  const REGEX_PRECEDING = new Set([
    '(',
    ',',
    '=',
    ':',
    '[',
    '!',
    '&',
    '|',
    '?',
    '{',
    '}',
    ';',
    '+',
    '-',
    '*',
    '%',
    '~',
    '^',
  ]);
  // 【補足】これらのキーワードの直後の '/' も正規表現の開始とみなす（例: `return /x/.test(s)`）。
  const REGEX_KEYWORDS = new Set([
    'return',
    'typeof',
    'instanceof',
    'in',
    'of',
    'new',
    'delete',
    'void',
    'throw',
    'case',
    'do',
    'else',
    'yield',
    'await',
  ]);

  const mask = (a, b, isComment) => {
    for (let x = a; x < b && x < n; x++) {
      code[x] = 0;
      if (isComment) comment[x] = 1;
    }
  };

  // 【補足】' または " で始まる文字列リテラルを読み飛ばしてマスクする。\ によるエスケープは
  // 次の 1 文字ごと飛ばす。改行で終わる（閉じ忘れ）場合もそこで打ち切る。
  function scanString(quote) {
    const start = i;
    i++;
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) {
        i++;
        break;
      }
      if (c === '\n') break;
      i++;
    }
    mask(start, i);
    lastCodeChar = quote;
    wordBuf = '';
  }

  // 【補足】テンプレートリテラル（`...`）の本文を読む。${ に出会ったら scanInterp() で
  // 埋め込み式をコードとして読み、対応する } で本文に戻る（ネストしたテンプレートにも対応）。
  function scanTemplateBody() {
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        code[i] = 0;
        if (i + 1 < n) code[i + 1] = 0;
        i += 2;
        continue;
      }
      if (c === '`') {
        code[i] = 0;
        i++;
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        code[i] = 0;
        code[i + 1] = 0;
        i += 2;
        scanInterp();
        continue;
      }
      code[i] = 0;
      i++;
    }
  }

  // 【補足】${ ... } の中身を読む。中の { } の深さを数え、深さ 0 の } で埋め込み式の終わりとする。
  function scanInterp() {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === "'" || c === '"') {
        scanString(c);
        continue;
      }
      if (c === '`') {
        code[i] = 0;
        i++;
        scanTemplateBody();
        continue;
      }
      if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
        scanComment();
        continue;
      }
      if (c === '{') {
        depth++;
        i++;
        continue;
      }
      if (c === '}') {
        if (depth === 0) {
          code[i] = 0;
          i++;
          return;
        }
        depth--;
        i++;
        continue;
      }
      i++;
    }
  }

  // 【補足】// 行コメント または /* */ ブロックコメントを読み飛ばし、コメントとして印を付ける。
  function scanComment() {
    const start = i;
    if (src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
    }
    mask(start, i, true);
  }

  // 【補足】現在位置の '/' が正規表現リテラルの開始になり得るか（直前のキーワード／記号で判定）。
  function regexAllowed() {
    if (wordBuf !== '') return REGEX_KEYWORDS.has(wordBuf);
    return REGEX_PRECEDING.has(lastCodeChar);
  }

  // 【補足】正規表現リテラル /.../flags を読む。文字クラス [...] 内の '/' は終端とみなさない。
  // 同じ行で閉じなければ正規表現ではなかった（割り算だった）とみなし、位置を戻して false を返す。
  function scanRegex() {
    const start = i;
    i++;
    let inClass = false;
    let closed = false;
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '\n') break;
      if (inClass) {
        if (c === ']') inClass = false;
        i++;
        continue;
      }
      if (c === '[') {
        inClass = true;
        i++;
        continue;
      }
      if (c === '/') {
        i++;
        closed = true;
        break;
      }
      i++;
    }
    if (!closed) {
      i = start + 1;
      return false;
    }
    while (i < n && /[dgimsuvy]/.test(src[i])) i++;
    mask(start, i);
    return true;
  }

  // 【補足】メインループ。1 文字ずつ見て、文字列・テンプレート・コメント・正規表現を振り分ける。
  // それ以外の文字では、正規表現判定用に「直前の識別子（wordBuf）」と「直前の非空白文字」を更新する。
  while (i < n) {
    const c = src[i];
    if (c === "'" || c === '"') {
      scanString(c);
      continue;
    }
    if (c === '`') {
      code[i] = 0;
      i++;
      scanTemplateBody();
      lastCodeChar = '`';
      wordBuf = '';
      continue;
    }
    if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      scanComment();
      wordBuf = '';
      continue;
    }
    if (c === '/' && regexAllowed() && scanRegex()) {
      lastCodeChar = '/';
      wordBuf = '';
      continue;
    }
    if (IDENT.test(c)) {
      wordBuf += c;
      lastCodeChar = c;
    } else {
      wordBuf = '';
      if (!/\s/.test(c)) lastCodeChar = c;
    }
    i++;
  }

  return { code, comment };
}

// Returns the index of the '}' matching the '{' at openIdx, or -1.
// （openIdx の '{' に対応する '}' の位置を返す。見つからなければ -1。）
// 【補足】マスク（code）が 0 の位置（文字列内の { } など）は数えない。
function scanBalanced(src, code, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (!code[i]) continue;
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Parses the opening tag that starts with '<' at lt. Returns
// { name, nameEnd, attrs, selfClosing, end } or { name, nameEnd, error }.
//
// 日本語
// lt の位置の '<' から始まる開きタグを解析する。成功時は
// { name, nameEnd, attrs, selfClosing, end }、失敗時は { name, nameEnd, error } を返す。
// 【補足】attrs の各要素は属性の種類（kind）ごとに形が違う:
//  - 'string'  : name="値"   … valueStart/valueEnd（引用符を含む範囲）
//  - 'expr'    : name={式}   … innerStart/innerEnd（{ } の内側の範囲）
//  - 'boolean' : name だけ    （例: <Box wrap>）
//  - 'spread'  : {...props}
// 各要素の start/end は元ソース上の位置で、後で属性をそのまま切り出して再利用するために使う。
function parseOpenTag(src, code, comment, lt) {
  const n = src.length;
  let i = lt + 1;
  while (i < n && code[i] && IDENT.test(src[i])) i++;
  const name = src.slice(lt + 1, i);
  const nameEnd = i;
  const attrs = [];

  // 【補足】空白とコメントを読み飛ばし、次のコード文字に着いたら true。
  // 文字列（マスクされたが comment ではない位置）に当たったら false（タグ内に想定外の文字列）。
  const skipInsignificant = () => {
    while (i < n) {
      if (code[i]) {
        if (/\s/.test(src[i])) {
          i++;
          continue;
        }
        return true;
      }
      if (comment[i]) {
        i++;
        continue;
      }
      return false;
    }
    return false;
  };

  for (;;) {
    if (!skipInsignificant()) {
      return {
        name,
        nameEnd,
        error:
          i >= n
            ? 'unterminated opening tag'
            : 'unexpected string in opening tag',
      };
    }
    const c = src[i];
    if (c === '>')
      return { name, nameEnd, attrs, selfClosing: false, end: i + 1 };
    if (c === '/' && src[i + 1] === '>') {
      return { name, nameEnd, attrs, selfClosing: true, end: i + 2 };
    }
    if (c === '{') {
      let p = i + 1;
      while (p < n && (comment[p] || (code[p] && /\s/.test(src[p])))) p++;
      if (src.slice(p, p + 3) !== '...') {
        return { name, nameEnd, error: 'expected spread attribute in {...}' };
      }
      const closeIdx = scanBalanced(src, code, i);
      if (closeIdx === -1) {
        return {
          name,
          nameEnd,
          error: 'unbalanced braces in spread attribute',
        };
      }
      attrs.push({ kind: 'spread', start: i, end: closeIdx + 1 });
      i = closeIdx + 1;
      continue;
    }
    if (!isIdentStart(c)) {
      return {
        name,
        nameEnd,
        error: `unexpected character in opening tag: ${JSON.stringify(c)}`,
      };
    }
    const ns = i;
    while (i < n && code[i] && /[A-Za-z0-9_$-]/.test(src[i])) i++;
    const aname = src.slice(ns, i);
    let q = i;
    while (q < n && code[q] && /\s/.test(src[q])) q++;
    if (src[q] === '=') {
      q++;
      while (q < n && code[q] && /\s/.test(src[q])) q++;
      const qc = src[q];
      if (qc === '"' || qc === "'") {
        let r = q + 1;
        while (r < n && src[r] !== qc) {
          if (src[r] === '\\') r++;
          r++;
        }
        if (r >= n)
          return {
            name,
            nameEnd,
            error: `unterminated value for attribute ${aname}`,
          };
        attrs.push({
          kind: 'string',
          name: aname,
          start: ns,
          end: r + 1,
          valueStart: q,
          valueEnd: r + 1,
        });
        i = r + 1;
      } else if (qc === '{') {
        const closeIdx = scanBalanced(src, code, q);
        if (closeIdx === -1) {
          return {
            name,
            nameEnd,
            error: `unbalanced braces in attribute ${aname}`,
          };
        }
        attrs.push({
          kind: 'expr',
          name: aname,
          start: ns,
          end: closeIdx + 1,
          innerStart: q + 1,
          innerEnd: closeIdx,
        });
        i = closeIdx + 1;
      } else {
        return {
          name,
          nameEnd,
          error: `malformed value for attribute ${aname}`,
        };
      }
    } else {
      attrs.push({ kind: 'boolean', name: aname, start: ns, end: i });
    }
  }
}

// Inspects an existing style object literal interior [start, end).
//
// 日本語
// 既存の style オブジェクトリテラルの内側 [start, end) を調べる。
// キー一覧 { keys } を返す。内側がマージするには危険すぎる場合は { error } を返す。
// 【補足】「キー: 値」の並びとして素直に読める場合だけ受け付ける。スプレッド（...）・コメント・
// 計算プロパティなどがあれば error にし、呼び出し元はそのタグを MANUAL 扱いにする。
// Returns { keys } or { error } when the interior is too risky to merge.
function analyzeStyleObject(src, code, comment, start, end) {
  const keys = [];
  let i = start;

  const skipWs = () => {
    while (i < end) {
      if (code[i]) {
        if (/\s/.test(src[i])) {
          i++;
          continue;
        }
        return null;
      }
      if (comment[i]) return 'comment inside existing style object';
      return null;
    }
    return null;
  };

  for (;;) {
    let err = skipWs();
    if (err) return { error: err };
    if (i >= end) return { keys };
    if (!code[i]) {
      if (src[i] !== '"' && src[i] !== "'") {
        return { error: 'unsupported expression inside existing style object' };
      }
      const q = src[i];
      let r = i + 1;
      while (r < end && src[r] !== q) {
        if (src[r] === '\\') r++;
        r++;
      }
      if (r >= end)
        return { error: 'unterminated string inside existing style object' };
      keys.push(src.slice(i + 1, r));
      i = r + 1;
    } else {
      const c = src[i];
      if (c === '.' && src.slice(i, i + 3) === '...') {
        return { error: 'spread inside existing style object' };
      }
      if (!/[A-Za-z0-9_$]/.test(c)) {
        return { error: 'unsupported key inside existing style object' };
      }
      let r = i;
      while (r < end && code[r] && IDENT.test(src[r])) r++;
      keys.push(src.slice(i, r));
      i = r;
    }
    err = skipWs();
    if (err) return { error: err };
    if (i >= end || !code[i] || src[i] !== ':') {
      return { error: 'unsupported entry inside existing style object' };
    }
    i++;
    let depth = 0;
    let saw = false;
    while (i < end) {
      if (!code[i]) {
        if (comment[i])
          return { error: 'comment inside existing style object' };
        saw = true;
        i++;
        continue;
      }
      const c = src[i];
      if (c === '{' || c === '[' || c === '(') depth++;
      else if (c === '}' || c === ']' || c === ')') {
        if (depth === 0)
          return { error: 'unbalanced value inside existing style object' };
        depth--;
      } else if (c === ',' && depth === 0) {
        break;
      }
      if (!/\s/.test(c)) saw = true;
      i++;
    }
    if (!saw) return { error: 'empty value inside existing style object' };
    if (i < end && code[i] && src[i] === ',') {
      i++;
      continue;
    }
  }
}

// Builds the style-collection plan for one opening tag, or null when there
// is nothing safe to collect (pushing a MANUAL note when applicable).
//
// 日本語
// 1 つの開きタグについて、スタイル集約の計画を作る。安全に集約できるものが無ければ null を返す
// （該当する場合は MANUAL のメモを notes に追加する）。
// 【補足】戻り値 { slotIdx, remove, styleText, count }:
//  - slotIdx  : 新しい style={{...}} を置く属性の位置（既存 style があればそこ、無ければ最初のスタイル prop）
//  - remove   : 削除する属性の位置の集合（集約した prop のうち slotIdx 以外）
//  - styleText: 書き出す `style={{ ... }}` の文字列
// 例: <Box padding={1} flexDirection="row"> → <box style={{ padding: 1, flexDirection: "row" }}>
// MANUAL になる例: スプレッド属性あり、同じ prop が重複、style 属性が複数、値なしの boolean prop、
// 既存 style が素のオブジェクトでない、既存 style と同じキーがある、など。
function planStyleCollection(src, code, comment, open, notes) {
  const attrs = open.attrs;
  const collectedIdx = [];
  let hasSpread = false;
  attrs.forEach((a, idx) => {
    if (a.kind === 'spread') hasSpread = true;
    else if (STYLE_PROPS.has(a.name)) collectedIdx.push(idx);
  });
  if (collectedIdx.length === 0) return null;

  const line = lineOf(src, open.start);
  const tag = `<${open.name}>`;
  const manual = (msg) => {
    notes.push({ line, msg: `${msg} on ${tag} — left for manual migration` });
    return null;
  };

  if (hasSpread) return manual('spread attribute(s) present');
  const seen = new Set();
  for (const idx of collectedIdx) {
    const nm = attrs[idx].name;
    if (seen.has(nm)) return manual(`duplicate style prop '${nm}'`);
    seen.add(nm);
  }
  const styleIdxs = [];
  attrs.forEach((a, idx) => {
    if (a.name === 'style') styleIdxs.push(idx);
  });
  if (styleIdxs.length > 1) return manual('multiple style attributes');

  const entries = [];
  for (const idx of collectedIdx) {
    const a = attrs[idx];
    let raw;
    if (a.kind === 'string') {
      raw = src.slice(a.valueStart, a.valueEnd);
      // A JSX string attribute and the JS string literal it gets pasted
      // into decode '\' escapes and '&…;' entities with opposite
      // semantics (JSX keeps a lone backslash literal and decodes
      // entities; JS re-parses escapes and keeps entities literal), so a
      // value carrying either marker cannot be copied verbatim into the
      // generated style object.
      //
      // 日本語
      // JSX の文字列属性と、それを貼り付ける先の JS 文字列リテラルとでは、'\' のエスケープと
      // '&…;' のエンティティの解釈が正反対である（JSX は単独のバックスラッシュを文字どおり残して
      // エンティティをデコードし、JS はエスケープを解釈し直してエンティティを文字どおり残す）。
      // そのため、どちらかの記号を含む値は生成する style オブジェクトにそのままコピーできない。
      const inner = raw.length >= 2 ? raw.slice(1, -1) : '';
      if (inner.includes('\\') || inner.includes('&')) {
        return manual(
          `style prop '${a.name}' has a string value with JSX-specific escape/entity semantics`,
        );
      }
    } else if (a.kind === 'expr') {
      raw = src.slice(a.innerStart, a.innerEnd).trim();
      if (raw === '')
        return manual(`empty expression for style prop '${a.name}'`);
    } else {
      return manual(`boolean shorthand style prop '${a.name}'`);
    }
    entries.push(`${a.name}: ${raw}`);
  }

  let slotIdx;
  let merged;
  if (styleIdxs.length === 1) {
    slotIdx = styleIdxs[0];
    const s = attrs[slotIdx];
    if (s.kind !== 'expr')
      return manual('existing style attribute is not an object expression');
    const inner = src.slice(s.innerStart, s.innerEnd);
    const t = inner.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) {
      return manual('existing style attribute is not a plain object literal');
    }
    const objOpen = s.innerStart + inner.indexOf('{');
    const objClose = s.innerStart + inner.lastIndexOf('}');
    const analysis = analyzeStyleObject(
      src,
      code,
      comment,
      objOpen + 1,
      objClose,
    );
    if (analysis.error)
      return manual(`existing style object: ${analysis.error}`);
    const collectedNames = collectedIdx.map((idx) => attrs[idx].name);
    const conflict = analysis.keys.find((k) => collectedNames.includes(k));
    if (conflict !== undefined) {
      return manual(`key '${conflict}' already present in style object`);
    }
    let base = src.slice(objOpen + 1, objClose).trim();
    if (base.endsWith(',')) base = base.slice(0, -1).trimEnd();
    merged =
      base === '' ? entries.join(', ') : `${base}, ${entries.join(', ')}`;
  } else {
    slotIdx = collectedIdx[0];
    merged = entries.join(', ');
  }

  const remove = new Set(collectedIdx.filter((idx) => idx !== slotIdx));
  return {
    slotIdx,
    remove,
    styleText: `style={{ ${merged} }}`,
    count: collectedIdx.length,
  };
}

// 【補足】計画（plan）に従って開きタグを組み立て直す。削除対象の属性は落とし、slotIdx の位置に
// style={{...}} を入れ、その他の属性は元のソース文字列をそのまま使う。タグ名は TAGS で小文字名に変換。
function renderOpenTag(src, open, plan) {
  const parts = [];
  open.attrs.forEach((a, idx) => {
    if (plan.remove.has(idx)) return;
    if (idx === plan.slotIdx) {
      parts.push(plan.styleText);
      return;
    }
    parts.push(src.slice(a.start, a.end));
  });
  const name = TAGS[open.name];
  return `<${name}${parts.length ? ' ' + parts.join(' ') : ''}${open.selfClosing ? ' />' : '>'}`;
}

// Transforms one source string. Returns
// { output, changed, notes: [{line, msg}], stats: {box, text, propsCollected, styleTags} }.
// （1 つのソース文字列を変換する。戻り値は
// { output, changed, notes: [{line, msg}], stats: {box, text, propsCollected, styleTags} }。）
// 【補足】エクスポートされた中心関数で、codemod.test.mjs から直接テストされる。
// 解析できないタグや対応の取れない閉じタグがあれば、bail() でファイル全体を変更せずに返す。
export function transformSource(src) {
  const { code, comment } = buildMask(src);
  const notes = [];
  const zeroStats = () => ({
    box: 0,
    text: 0,
    propsCollected: 0,
    styleTags: 0,
  });
  const bail = (msg, at) => ({
    output: src,
    changed: false,
    notes: [...notes, { line: lineOf(src, at), msg }],
    stats: zeroStats(),
  });

  // 【補足】手順 1: コード部分を走査して、対象タグ（Box/Text）の開き・閉じイベントを位置順に集める。
  // 直前が識別子文字の '<' は比較演算子やジェネリクス（例: Array<Box>）なので除外する。
  // <Box.Item> のようなメンバー要素は自動変換せず MANUAL として記録する。
  const n = src.length;
  const events = [];
  for (let k = 0; k < n; k++) {
    if (!code[k] || src[k] !== '<') continue;
    if (src[k + 1] === '/') {
      let j = k + 2;
      while (j < n && IDENT.test(src[j])) j++;
      const nm = src.slice(k + 2, j);
      if (!(nm in TAGS)) continue;
      let g = j;
      while (g < n && /\s/.test(src[g])) g++;
      if (src[g] !== '>') continue;
      events.push({ type: 'close', name: nm, start: k, end: g + 1 });
      k = g;
      continue;
    }
    if (!isIdentStart(src[k + 1])) continue;
    if (k > 0 && code[k - 1] && IDENT.test(src[k - 1])) continue;
    let j = k + 1;
    while (j < n && IDENT.test(src[j])) j++;
    const nm = src.slice(k + 1, j);
    if (!(nm in TAGS)) continue;
    if (src[j] === '.') {
      notes.push({
        line: lineOf(src, k),
        msg: `member element <${nm}....> — left for manual migration`,
      });
      continue;
    }
    const parsed = parseOpenTag(src, code, comment, k);
    if (parsed.error) {
      return bail(
        `could not parse <${nm}> (${parsed.error}) — file left unchanged`,
        k,
      );
    }
    events.push({ type: 'open', name: nm, start: k, ...parsed });
  }

  // 【補足】手順 2: スタックで開きタグと閉じタグを対応付け、要素（open/close の組）の一覧を作る。
  // 自己終了タグ（<Box />）は閉じタグ無しの要素になる。
  const stack = [];
  const elements = [];
  for (const ev of events) {
    if (ev.type === 'open') {
      if (ev.selfClosing) elements.push({ open: ev, close: null });
      else stack.push(ev);
      continue;
    }
    const top = stack.pop();
    if (!top || top.name !== ev.name) {
      return bail(
        `mismatched closing tag </${ev.name}> — file left unchanged`,
        ev.start,
      );
    }
    elements.push({ open: top, close: ev });
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return bail(`unclosed <${top.name}> — file left unchanged`, top.start);
  }

  // 【補足】手順 3: 要素ごとに編集を作る。スタイル集約できるなら開きタグ全体を置き換え、
  // できなければタグ名部分だけを置き換える。閉じタグはタグ名部分（"</" の後ろ）だけを置き換える。
  const stats = zeroStats();
  const edits = [];
  for (const el of elements) {
    const plan = planStyleCollection(src, code, comment, el.open, notes);
    if (plan) {
      edits.push({
        start: el.open.start,
        end: el.open.end,
        text: renderOpenTag(src, el.open, plan),
      });
      stats.propsCollected += plan.count;
      stats.styleTags++;
    } else {
      edits.push({
        start: el.open.start + 1,
        end: el.open.start + 1 + el.open.name.length,
        text: TAGS[el.open.name],
      });
    }
    if (el.close) {
      edits.push({
        start: el.close.start + 2,
        end: el.close.start + 2 + el.close.name.length,
        text: TAGS[el.close.name],
      });
    }
    if (el.open.name === 'Box') stats.box++;
    else stats.text++;
  }

  // 【補足】手順 4: 編集を開始位置順に並べ、元ソースの「編集の間の部分」と置換文字列を順につなげる。
  // 編集範囲が重なっていたら（本来起きない）安全のため変更せずに終える。
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let last = 0;
  for (const e of edits) {
    if (e.start < last) return bail('internal error: overlapping edits', 0);
    out += src.slice(last, e.start) + e.text;
    last = e.end;
  }
  out += src.slice(last);

  return { output: out, changed: out !== src, notes, stats };
}

// 【補足】引数のファイル／ディレクトリから .tsx/.jsx ファイルを集める（重複除去、隠しディレクトリと
// SKIP_DIRS は除外）。存在しないパスは例外。
function collectFiles(targets) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && /\.(tsx|jsx)$/.test(ent.name)) push(p);
    }
  };
  for (const t of targets) {
    const st = statSync(t, { throwIfNoEntry: false });
    if (!st) throw new Error(`no such file or directory: ${t}`);
    if (st.isDirectory()) walk(t);
    else if (/\.(tsx|jsx)$/.test(t)) push(t);
    else console.error(`warning: skipping ${t} (not .tsx/.jsx)`);
  }
  return out;
}

function usage() {
  return [
    'Usage: node ink-to-opentui.mjs [--dry-run|--apply] <file-or-dir>...',
    '',
    'Conservative ink -> opentui JSX codemod.',
    '  --dry-run (default)  report planned changes per file, write nothing',
    '  --apply              write changes to files',
    '',
    'Renames <Box>/<Text> to <box>/<text> and moves known style props into',
    'style={{...}}. Anything unsafe is reported as MANUAL and left unchanged.',
    '',
  ].join('\n');
}

// 【補足】CLI のエントリー。引数を解析し、各ファイルに transformSource() を適用して結果を表示し、
// --apply のときだけ書き込む。引数エラーは終了コード 2、読み書きエラーがあれば終了コード 1。
function main() {
  const args = process.argv.slice(2);
  let apply = false;
  const targets = [];
  for (const a of args) {
    if (a === '-h' || a === '--help') {
      process.stdout.write(usage());
      return;
    }
    if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else if (a.startsWith('-')) {
      console.error(`unknown option: ${a}\n\n${usage()}`);
      process.exit(2);
    } else targets.push(a);
  }
  if (targets.length === 0) {
    console.error(usage());
    process.exit(2);
  }
  let files;
  try {
    files = collectFiles(targets);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (files.length === 0) {
    console.error('no .tsx/.jsx input files found');
    process.exit(2);
  }
  const mode = apply ? 'apply' : 'dry-run';
  const totals = {
    files: files.length,
    changed: 0,
    box: 0,
    text: 0,
    props: 0,
    styleTags: 0,
    manual: 0,
  };
  let ioError = false;
  for (const f of files) {
    let src;
    try {
      src = readFileSync(f, 'utf8');
    } catch (err) {
      console.error(`[${mode}] ${f}\n  error: ${err.message}`);
      ioError = true;
      continue;
    }
    const res = transformSource(src);
    console.log(`[${mode}] ${f}`);
    console.log(
      `  rename: ${res.stats.box + res.stats.text} element(s) (box: ${res.stats.box}, text: ${res.stats.text})`,
    );
    console.log(
      `  style: ${res.stats.propsCollected} prop(s) collected into style on ${res.stats.styleTags} tag(s)`,
    );
    for (const note of res.notes)
      console.log(`  MANUAL (line ${note.line}): ${note.msg}`);
    if (!res.changed) console.log('  no changes');
    else if (apply) {
      try {
        writeFileSync(f, res.output);
        console.log('  written');
      } catch (err) {
        console.error(`  error writing file: ${err.message}`);
        ioError = true;
        continue;
      }
    }
    totals.box += res.stats.box;
    totals.text += res.stats.text;
    totals.props += res.stats.propsCollected;
    totals.styleTags += res.stats.styleTags;
    totals.manual += res.notes.length;
    if (res.changed) totals.changed++;
  }
  const suffix = apply ? '' : ' — dry-run, nothing written';
  console.log(
    `Summary (${mode}): ${totals.files} file(s), ${totals.changed} changed, ` +
      `${totals.box + totals.text} element(s) renamed (box: ${totals.box}, text: ${totals.text}), ` +
      `${totals.props} prop(s) collected, ${totals.manual} MANUAL note(s)${suffix}`,
  );
  if (ioError) process.exitCode = 1;
}

// 【補足】`node ink-to-opentui.mjs` として直接実行されたときだけ main() を呼ぶ（import 時は実行しない）。
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}

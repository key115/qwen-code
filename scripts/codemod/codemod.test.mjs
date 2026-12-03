// Self-test for ink-to-opentui.mjs. Run with: node scripts/codemod/codemod.test.mjs
// ink-to-opentui.mjs の自己テスト。実行方法: node scripts/codemod/codemod.test.mjs
// 【補足】このファイルの役割: scripts/codemod/ink-to-opentui.mjs（Ink の <Box>/<Text> JSX を
// OpenTUI の <box>/<text> + style={{...}} 形式に書き換えるコードモッド）の動作を検証する。
// - vitest などのテストランナーは使わず、自前の test() 関数と node:assert で動く単体スクリプト。
// - transformSource() を直接呼ぶ「関数レベル」のテストと、子プロセスで CLI を起動する「CLI レベル」の
//   テストの 2 種類がある。
// - 期待値は fixtures/before.tsx（変換前）と fixtures/after.tsx（変換後の正解）に置かれている。
// - 1 件でも失敗すると最後に exit code 1 で終了するので、CI からも失敗を検知できる。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'prettier';
import { transformSource } from './ink-to-opentui.mjs';

// 【補足】ESM（"type": "module"）では CommonJS の __dirname が使えないため、
// import.meta.url（このファイルの file:// URL）からディレクトリパスを求めている。
const here = dirname(fileURLToPath(import.meta.url));
const codemod = join(here, 'ink-to-opentui.mjs');
const before = readFileSync(join(here, 'fixtures', 'before.tsx'), 'utf8');
const after = readFileSync(join(here, 'fixtures', 'after.tsx'), 'utf8');
// 【補足】リポジトリ直下の .prettierrc.json を読み込み、正規化（normalize）時に同じ整形ルールを使う。
const config = JSON.parse(
  readFileSync(join(here, '..', '..', '.prettierrc.json'), 'utf8'),
);
// The fixture is the codemod output plus prettier formatting, so compare after
// normalizing both sides (prettier 3's format() is async-only).
//
// 日本語
// フィクスチャ（after.tsx）は「コードモッドの出力を prettier で整形したもの」なので、
// 比較前に両方を prettier で正規化してから比べる（prettier 3 の format() は async 専用）。
// 【補足】そのため normalize() は Promise を返し、呼び出し側では await が必要になる。
const normalize = (src) => format(src, { ...config, parser: 'typescript' });

// 【補足】失敗件数と実行件数のカウンタ。ファイル末尾でこの値を見て exit code を決める。
let failures = 0;
let count = 0;

// 【補足】最小限の自作テストランナー。fn が例外を投げたら FAIL として記録し、次のテストへ進む
// （1 件の失敗で全体が止まらないようにするため）。TAP 風に "ok N - 名前" を出力する。
async function test(name, fn) {
  count++;
  try {
    await fn();
    console.log(`ok ${count} - ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL ${count} - ${name}`);
    console.error(err && err.message ? err.message : err);
  }
}

// 【補足】コードモッドを実際の CLI として子プロセスで起動する。process.execPath は今動いている
// node 実行ファイルのパス。spawnSync は終了まで同期的に待ち、status/stdout/stderr を返す。
function runCli(args) {
  return spawnSync(process.execPath, [codemod, ...args], { encoding: 'utf8' });
}

// 【補足】基本ケース: before.tsx を変換した結果が after.tsx と（整形差を除いて）一致し、
// 手動対応が必要な注記（notes）が 0 件であることを確認する。
await test('fixture: transform matches after.tsx', async () => {
  const res = transformSource(before);
  assert.equal(res.changed, true);
  assert.equal(await normalize(res.output), await normalize(after));
  assert.equal(res.notes.length, 0);
});

// 【補足】冪等性（idempotent）の確認: すでに変換済みのコードに再度かけても何も変わらないこと。
// 何度実行しても壊れないことは、コードモッドを段階的に適用する運用で重要。
await test('fixture: idempotent on after.tsx', () => {
  const res = transformSource(after);
  assert.equal(res.changed, false);
  assert.equal(res.output, after);
});

// 【補足】変換統計（stats）の確認。<Box>→<box> が 5 個、<Text>→<text> が 3 個、
// style へ移した props が 12 個、style 属性を作成/マージしたタグが 5 個、というフィクスチャ固有の数値。
// フィクスチャを変更したらこの数値も合わせて更新する必要がある。
await test('fixture: stats count renamed elements and collected props', () => {
  const res = transformSource(before);
  assert.equal(res.stats.box, 5);
  assert.equal(res.stats.text, 3);
  assert.equal(res.stats.propsCollected, 12);
  assert.equal(res.stats.styleTags, 5);
});

// 【補足】CLI テスト用の一時ディレクトリ。テストごとに sample.tsx を before.tsx の内容で書き直し、
// 最後に finally で必ず削除する（テスト失敗時もゴミを残さないため）。
const tmpDir = join(here, '.tmp-test');
mkdirSync(tmpDir, { recursive: true });
const tmpFile = join(tmpDir, 'sample.tsx');

try {
  // 【補足】安全側のデフォルト: オプションなしではドライラン（変更計画を表示するだけ）で、
  // ファイルは一切書き換えないことを確認する。
  await test('cli: default is dry-run and writes nothing', () => {
    writeFileSync(tmpFile, before);
    const r = runCli([tmpFile]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry-run\]/);
    assert.match(r.stdout, /dry-run, nothing written/);
    assert.equal(readFileSync(tmpFile, 'utf8'), before);
  });

  // 【補足】明示的に --dry-run を付けた場合も書き込まないこと。
  await test('cli: --dry-run writes nothing', () => {
    writeFileSync(tmpFile, before);
    const r = runCli(['--dry-run', tmpFile]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(tmpFile, 'utf8'), before);
  });

  // 【補足】--apply を付けたときだけ実際にファイルを書き換え、結果が after.tsx と一致すること。
  await test('cli: --apply rewrites to fixture after.tsx', async () => {
    writeFileSync(tmpFile, before);
    const r = runCli(['--apply', tmpFile]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[apply\]/);
    assert.match(r.stdout, /written/);
    assert.equal(
      await normalize(readFileSync(tmpFile, 'utf8')),
      await normalize(after),
    );
  });

  // 【補足】ファイルでなくディレクトリを渡すと配下の .tsx を走査して処理対象にすること。
  await test('cli: directory input is scanned', () => {
    writeFileSync(tmpFile, before);
    const r = runCli(['--dry-run', tmpDir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sample\.tsx/);
    assert.equal(readFileSync(tmpFile, 'utf8'), before);
  });
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 【補足】以下の "manual:" テスト群は、コードモッドが安全に判断できないケースで
// 「MANUAL（手動対応）」として notes に記録し、無理に変換しないことを確認する。
// スプレッド属性 {...rest} があると、どの props が style 相当か判断できないので
// props は動かさずタグ名だけリネームする。
await test('manual: spread attribute keeps props, still renames', () => {
  const src = 'const x = <Box {...rest} padding={1}>hi</Box>;';
  const res = transformSource(src);
  assert.equal(res.output, 'const x = <box {...rest} padding={1}>hi</box>;');
  assert.ok(res.notes.some((nt) => /spread/.test(nt.msg)));
});

// 【補足】構文として不正な属性（padding=1 のように値が {} や "" で囲まれていない）がある場合は、
// ファイル全体を変更せずに残し、注記を 1 件出す。
await test('manual: malformed attribute leaves file unchanged', () => {
  const src = 'const x = <Box padding=1>bad</Box>;';
  const res = transformSource(src);
  assert.equal(res.output, src);
  assert.equal(res.changed, false);
  assert.equal(res.notes.length, 1);
});

// 【補足】既存の style オブジェクトにスプレッド（...base）があると、マージ結果のキー優先順位が
// 変わる恐れがあるため、style へのマージはせずリネームだけ行う。
await test('manual: existing style with spread renames only', () => {
  const src = 'const x = <Box style={{ ...base }} padding={1}>hi</Box>;';
  const res = transformSource(src);
  assert.equal(
    res.output,
    'const x = <box style={{ ...base }} padding={1}>hi</box>;',
  );
  assert.ok(
    res.notes.some((nt) => /spread inside existing style object/.test(nt.msg)),
  );
});

// 【補足】既存 style に同名キー（padding）が既にある場合、どちらを優先すべきか判断できないので
// マージせず、"already present" という注記を出す。
await test('manual: conflicting key in existing style object', () => {
  const src = 'const x = <Box style={{ padding: 4 }} padding={1}>x</Box>;';
  const res = transformSource(src);
  assert.equal(
    res.output,
    'const x = <box style={{ padding: 4 }} padding={1}>x</box>;',
  );
  assert.ok(res.notes.some((nt) => /already present/.test(nt.msg)));
});

// 【補足】style が変数参照（baseStyle）などオブジェクトリテラル以外の場合は中身が分からないため
// マージしない。
await test('manual: non-object style expression is not merged', () => {
  const src = 'const x = <Box style={baseStyle} padding={1}>x</Box>;';
  const res = transformSource(src);
  assert.equal(
    res.output,
    'const x = <box style={baseStyle} padding={1}>x</box>;',
  );
  assert.ok(res.notes.length >= 1);
});

// 【補足】開きタグと閉じタグが食い違う（<Box>…</Text>）壊れた JSX はファイル全体を変更しない。
await test('manual: mismatched closing tag leaves file unchanged', () => {
  const src = 'const x = <Box>a</Text>;';
  const res = transformSource(src);
  assert.equal(res.output, src);
  assert.ok(res.notes.length >= 1);
});

// 【補足】誤検出しないことの確認:
// - useRef<Box>(null) のようなジェネリクスの型引数
// - <div> や <span> のような対象外のタグ
// - 文字列リテラル内の "<Box>"
// はどれも JSX の <Box> ではないので書き換えてはいけない。
await test('ignore: generics, foreign tags and strings untouched', () => {
  const src = [
    'const r = useRef<Box>(null);',
    'const v = <div className="a"><span>hi</span></div>;',
    'const s = "<Box>not jsx</Box>";',
    '',
  ].join('\n');
  const res = transformSource(src);
  assert.equal(res.changed, false);
  assert.equal(res.output, src);
});

// 【補足】JavaScript の字句解析では "/" が除算か正規表現リテラルの開始かを文脈で判断する必要がある。
// 閉じタグ </Box> の "/" を正規表現の開始と誤認すると、以降のコードを「文字列/正規表現の中」と
// みなして変換漏れが起きる。その回帰テスト。
await test('regex mask: closing-tag slash is not a regex start', () => {
  const src =
    'const a = <Box>x</Box>; const b = <Text>y</Text>; const half = n / 2;';
  const res = transformSource(src);
  assert.equal(
    res.output,
    'const a = <box>x</box>; const b = <text>y</text>; const half = n / 2;',
  );
  assert.equal(res.stats.text, 1);
  assert.equal(res.notes.length, 0);
});

// 【補足】JSX の文字列属性値は JS の文字列とエスケープの意味が異なる（JSX 属性ではバックスラッシュは
// エスケープにならず、HTML エンティティ（&nbsp; 等）は解釈される）。style={{ margin: "..." }} に
// そのままコピーすると値が変わってしまうため、バックスラッシュやエンティティを含む値は変換せず注記を出す。
await test('manual: string style value with backslash is not copied verbatim', () => {
  const src = 'const x = <Box margin="a\\b" padding={1}>x</Box>';
  const res = transformSource(src);
  assert.equal(res.output, 'const x = <box margin="a\\b" padding={1}>x</box>');
  assert.ok(res.notes.some((nt) => /escape\/entity semantics/.test(nt.msg)));
});

// 【補足】上と同じ理由で、HTML エンティティ（&nbsp;）を含む値も変換しないことを確認する。
await test('manual: string style value with HTML entity is not copied verbatim', () => {
  const src = 'const x = <Box margin="1&nbsp;2">x</Box>';
  const res = transformSource(src);
  assert.equal(res.output, 'const x = <box margin="1&nbsp;2">x</box>');
  assert.ok(res.notes.some((nt) => /escape\/entity semantics/.test(nt.msg)));
});

// 【補足】1 件でも失敗があれば exit code 1 で終了し、CI に失敗を伝える。
if (failures > 0) {
  console.error(`# ${failures}/${count} test(s) failed`);
  process.exit(1);
}
console.log(`# ${count}/${count} tests passed`);

// Runs from `prepublishOnly`: a published version cannot be replaced, so refuse
// to pack artifacts that consumers could not resolve.
// `prepublishOnly`（npm publish 直前）から実行される。公開したバージョンは差し替えられないので、
// 利用者が解決（import）できない成果物をパッケージ化することを拒否する。
//
// 【補足】このファイルの役割: @qwen-code/web-shell を npm に公開する前の安全確認スクリプト。
// 検査内容:
// 1. `npm pack --dry-run` で実際に同梱されるファイル一覧を取得し、NOTICES.txt があるか。
// 2. package.json の `exports` の各ターゲットが、Node が受け付ける形式で、実在し、同梱されるか。
//    JS ならその中の相対 import 先のチャンクも同梱されるか。
// 3. '.' と './transcript' を DOM の無い素の Node で import できるか（SSR 等で使えるか）。
// 4. 型定義（dist/types/*.d.ts）がリポジトリ内でしか入手できない dev 依存を参照していないか。
// 問題があれば problems に積み、最後にまとめて表示して終了コード 1 で公開を止める。
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isBuiltin } from 'node:module';
import pkg from '../package.json' with { type: 'json' };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

// Existing on disk says nothing about shipping: `files` publishes `dist/*.js`,
// and an npm glob does not cross a `/`, so anything the build emits below
// `dist/` is left out. Ask npm which paths it would actually pack.
// npm pack does not run `prepublishOnly`; `--ignore-scripts` prevents future
// pack-time hooks from re-entering this verifier.
//
// 日本語
// ディスク上に存在しても、公開物に含まれるとは限らない。`files` は `dist/*.js` を公開対象にしており、
// npm の glob は `/` をまたがないので、ビルドが `dist/` より深い階層に出したものは除外される。
// だから npm に「実際にどのパスを同梱するか」を問い合わせる。
// npm pack は `prepublishOnly` を実行しない。`--ignore-scripts` は、将来 pack 時のフックが追加されても
// この検証スクリプトに再入しないようにするため。
let packed;
try {
  packed = new Set(
    JSON.parse(
      execSync('npm pack --dry-run --json --ignore-scripts', {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )[0].files.map((file) => file.path),
  );
} catch (error) {
  // No list means no membership check, and a published version cannot be
  // replaced: report it and let the run below refuse the publish.
  // 一覧が無ければ同梱チェックができず、公開済みバージョンは差し替えられない。
  // 問題として報告し、後続の処理で公開を拒否させる。
  problems.push(`could not determine the packed file list: ${error.message}`);
}

// npm lists packed paths relative to the package root, posix-separated and
// without the leading `./` that `exports` targets carry, so both sides of a
// membership check have to be reduced to that form first.
// npm は同梱パスを「パッケージルートからの相対・POSIX 区切り（/）・`exports` のターゲットが持つ
// 先頭の `./` 無し」で列挙する。だから同梱判定の両側を先にその形に揃える必要がある。
const packPath = (target) => relative(root, target).split(sep).join('/');

if (packed && !packed.has('NOTICES.txt')) {
  problems.push(
    'bundled dependency NOTICES.txt is missing from the npm package',
  );
}

// A `.`/`..` path segment (also percent-encoded, which Node rejects the same
// way) anywhere in a declared `exports` target. Deliberately not `_`: Node
// resolves `./dist/_/*.js` normally.
// 宣言された `exports` ターゲットのどこかにある `.` / `..` のパス区切り要素（Node が同様に拒否する
// パーセントエンコード形 %2e も含む）。`_` は意図的に対象外: Node は `./dist/_/*.js` を普通に解決する。
const invalidTargetSegment = /(^|\/)(\.|%2e)(\.|%2e)?(\/|$)/i;

// 【補足】exports は `"./x": "./dist/x.js"` のような文字列か、`{ import, types, ... }` の条件付き
// オブジェクトのどちらか。両方を [キー, ターゲット] の組の平坦な配列に揃える。
const entryPoints = Object.entries(pkg.exports).flatMap(([key, entry]) =>
  typeof entry === 'string'
    ? [[key, entry]]
    : Object.values(entry).map((value) => [key, value]),
);
const seen = new Set();
for (const [key, entry] of entryPoints) {
  // `[key, entry]` pairs are fresh arrays, so identity dedup (`new Set` over
  // the pairs) would never fire. The key is part of the dedup text on
  // purpose: which branch a pair takes depends on the key, so two keys
  // sharing one target must both be checked.
  // `[key, entry]` の組は毎回新しい配列なので、組そのものを `new Set` に入れる同一性での重複除去は
  // 決して効かない。重複判定の文字列にキーを意図的に含めている: どの分岐に進むかはキーで決まるので、
  // 同じターゲットを共有する 2 つのキーは両方とも検査する必要がある。
  if (seen.has(key + '\0' + entry)) continue;
  seen.add(key + '\0' + entry);
  // Node resolves an `exports` target only when it is a `./`-relative path
  // whose segments are all real names. A bare (`dist/*`), rooted (`/dist/*`)
  // or dot-segment (`./dist/../dist/*.js`) target throws
  // `ERR_INVALID_PACKAGE_TARGET` for every specifier through that key, so the
  // family it names is unresolvable no matter what the tarball ships. Check
  // the DECLARED string: `join` below normalizes dot segments away, and
  // matching the normalized path would certify a target Node refuses to
  // resolve. The segment test runs after the `./` prefix is stripped, or
  // `(^|\/)` would match that prefix itself and reject every valid target.
  //
  // 日本語
  // Node が `exports` のターゲットを解決するのは、`./` 始まりの相対パスで、すべての区切り要素が
  // 実在の名前である場合だけ。素のパス（`dist/*`）、ルート始まり（`/dist/*`）、ドット要素を含むもの
  // （`./dist/../dist/*.js`）は、そのキー経由のすべての指定子で `ERR_INVALID_PACKAGE_TARGET` を投げるので、
  // tarball に何が入っていても解決できない。検査するのは「宣言された」文字列であること: 下の `join` は
  // ドット要素を正規化して消してしまうので、正規化後のパスで照合すると Node が拒否するターゲットを
  // 合格させてしまう。区切り要素の検査は先頭の `./` を取り除いてから行う。そうしないと `(^|\/)` が
  // その接頭辞自体にマッチし、正しいターゲットまですべて拒否してしまう。
  if (!entry.startsWith('./') || invalidTargetSegment.test(entry.slice(2))) {
    problems.push(`${entry} is not a valid "exports" target`);
    continue;
  }
  // A subpath pattern (`"./*": "./dist/*"`) names a family of files, not a
  // path: statting it literally would report a false `missing`. Hold the
  // family against the packed list instead — at least one packed file must
  // match, or the manifest advertises subpaths the tarball does not ship.
  // Node gives `*` pattern meaning only when the KEY carries it, so gate on
  // both sides: a `*` target under a literal key is a literal path and keeps
  // the checks below, and a pattern key with a literal target still needs the
  // relative-import chunk scan the `continue` would skip. A pattern key also
  // has to be a `./`-prefixed subpath key — `"dist/*"` and `"*"` are not, and
  // mixing them with `"."` makes Node reject the whole manifest with
  // `ERR_INVALID_PACKAGE_CONFIG`, root specifier included — and Node honours
  // it only when it carries exactly one `*`, substituting that one capture
  // into every `*` in the target. So the gate requires the prefix and counts
  // stars on the key, and the regex captures on the first `*` and
  // back-references that capture for every later `*` instead of matching each
  // star independently. That back-reference has to be named: `\1` followed
  // immediately by a digit (`./dist/*/*1.js`) compiles as the Annex B octal
  // escape U+0009 rather than as a reference, leaving a pattern no packed
  // path can satisfy — which would refuse a manifest Node resolves fine.
  //
  // 日本語
  // サブパスパターン（`"./*": "./dist/*"`）は 1 つのパスではなくファイルの集合を指す。文字どおりに
  // stat すると誤って「missing」と報告してしまう。代わりに集合を同梱一覧と照合し、少なくとも 1 つの同梱
  // ファイルが一致しなければならない（さもなくば tarball に無いサブパスを package.json が宣伝していることになる）。
  // Node が `*` をパターンとして扱うのはキー側に `*` がある場合だけなので、両側で判定する。リテラルなキーの下の
  // `*` 付きターゲットはリテラルなパスなので下の検査を続け、パターンキー + リテラルターゲットの場合も
  // `continue` で飛ばされる相対 import のチャンク走査が必要になる。パターンキーは `./` 始まりのサブパスキーで
  // なければならない（`"dist/*"` や `"*"` は違い、それらを `"."` と混在させると Node はルート指定子も含めて
  // マニフェスト全体を `ERR_INVALID_PACKAGE_CONFIG` で拒否する）。また Node は `*` がちょうど 1 つの場合だけ
  // 受け付け、その 1 つのキャプチャをターゲット内のすべての `*` に代入する。そこで判定では接頭辞を要求し、
  // キー側の `*` の数を数え、正規表現では最初の `*` でキャプチャして以降の `*` はそのキャプチャを後方参照する
  // （各 `*` を独立にマッチさせない）。後方参照には名前を付ける必要がある: `\1` の直後に数字が続くと
  // （`./dist/*/*1.js`）、参照ではなく Annex B の 8 進エスケープ U+0009 として解釈され、どの同梱パスにも
  // 一致しないパターンになってしまう。そうなると Node が問題なく解決するマニフェストを拒否してしまう。
  // 【補足】例: ターゲット './dist/*.js' は正規表現 ^dist/(?<s>.*)\.js$ に変換されて同梱一覧と照合される。
  if (
    key.startsWith('./') &&
    key.split('*').length === 2 &&
    entry.includes('*')
  ) {
    if (packed) {
      const escaped = packPath(join(root, entry)).replace(
        /[.+?^${}()|[\]\\]/g,
        '\\$&',
      );
      const [first, ...rest] = escaped.split('*');
      const pattern =
        first +
        rest
          .map((part, i) => (i === 0 ? '(?<s>.*)' : '\\k<s>') + part)
          .join('');
      if (![...packed].some((file) => new RegExp(`^${pattern}$`).test(file))) {
        problems.push(`${entry} matches no file in the npm package`);
      }
    }
    continue;
  }
  const target = join(root, entry);
  if (!existsSync(target)) {
    problems.push(`missing ${entry}`);
    continue;
  }
  if (packed && !packed.has(packPath(target))) {
    problems.push(`${entry} was built but is not included in the npm package`);
    continue;
  }
  // The bundles share chunks by relative path, and `files` publishes them by
  // globbing `dist/*.js`. A chunk emitted into a subdirectory would be
  // announced by an entry point but never packed.
  // 各バンドルは相対パスでチャンクを共有し、`files` は `dist/*.js` の glob で公開する。
  // サブディレクトリに出力されたチャンクは、エントリポイントから参照されるのに同梱されない。
  // 【補足】そこでエントリ JS 内の `from './x'` / `import('./x')` を正規表現で拾い、その先が実在し同梱されるか確認する。
  if (!entry.endsWith('.js')) continue;
  for (const [, specifier] of readFileSync(target, 'utf8').matchAll(
    /(?:from|import\()\s*['"](\.[^'"]+)['"]/g,
  )) {
    const imported = resolve(dirname(target), specifier);
    if (!existsSync(imported)) {
      problems.push(`${entry} imports ${specifier}, which was not built`);
    } else if (packed && !packed.has(packPath(imported))) {
      problems.push(
        `${entry} imports ${specifier}, which is not included in the npm package`,
      );
    }
  }
}

// 【補足】ルート（'.'）と './transcript' のエントリを、別プロセスの素の Node（window/document 等の
// DOM グローバルが無い環境）で実際に import してみる。モジュール読み込み時に DOM に触れるコードがあると
// 失敗するので、CLI の HTML エクスポートなど Node 側から読み込む利用者が壊れないことを保証できる。
for (const key of ['.', './transcript']) {
  const exported = pkg.exports[key];
  const entry = typeof exported === 'string' ? exported : exported?.import;
  if (!entry?.startsWith('./') || entry.includes('*')) continue;
  const target = join(root, entry);
  if (!existsSync(target) || (packed && !packed.has(packPath(target))))
    continue;
  const imported = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `await import(${JSON.stringify(pathToFileURL(target).href)})`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  if (imported.status !== 0) {
    const detail = imported.stderr.trim().split('\n').at(-1);
    problems.push(
      `${key} cannot be imported by Node without DOM globals${detail ? `: ${detail}` : ''}`,
    );
  }
}

// Published declarations must resolve without this repository's dev dependencies.
// 公開する型定義は、このリポジトリの dev 依存なしで解決できなければならない。
// 【補足】手順: .d.ts からコメントを除去 → import/from の指定子を抽出 → 相対パスと Node 組み込みは除外 →
// パッケージ名（@scope/name か name）に変換 → 自分自身・dependencies・peerDependencies、
// またはその @types/xxx（@scope/name は @types/scope__name）に含まれなければ問題とする。
const typeDependencies = new Set([
  pkg.name,
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
]);
const typesDir = join(root, 'dist/types');
if (existsSync(typesDir)) {
  for (const name of readdirSync(typesDir, { recursive: true })) {
    if (!name.endsWith('.d.ts')) continue;
    if (packed && !packed.has(packPath(join(typesDir, name)))) continue;
    const source = readFileSync(join(typesDir, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const [, specifier] of source.matchAll(
      /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g,
    )) {
      if (specifier.startsWith('.') || isBuiltin(specifier)) continue;
      const dependency = specifier.startsWith('@')
        ? specifier.split('/').slice(0, 2).join('/')
        : specifier.split('/')[0];
      const typesPackage = `@types/${dependency.replace(/^@/, '').replace('/', '__')}`;
      if (
        !typeDependencies.has(dependency) &&
        !typeDependencies.has(typesPackage)
      ) {
        problems.push(`dist/types/${name} imports the repo-only ${specifier}`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error(
    `Refusing to publish @qwen-code/web-shell:\n${problems
      .map((problem) => `  - ${problem}`)
      .join('\n')}`,
  );
  process.exit(1);
}

#!/usr/bin/env node
/**
 * Brand creation script for the Tauri desktop shell.
 *
 * Patches packages/desktop so a branded desktop app can be built from
 * a minimal brand.json. Replaces the Electron-era brand-create.ts, removed
 * together with the former Electron packages/desktop (PR 9085); this Tauri
 * shell has since taken over that path.
 *
 * Usage:
 *   node brand-create.mjs --shell-root /path/to/packages/desktop \
 *     --config /path/to/brand.json
 *
 * Requires Node >= 18. No external dependencies.
 *
 * 日本語
 * Tauri 製デスクトップシェル用のブランド作成スクリプト。
 *
 * 最小限の brand.json から独自ブランドのデスクトップアプリをビルドできるよう、
 * packages/desktop を書き換える（パッチを当てる）。Electron 時代の brand-create.ts を置き換えるもので、
 * 旧 Electron 版 packages/desktop と一緒に削除された（PR 9085）。以後はこの Tauri シェルがその役割を引き継いでいる。
 *
 * 使い方:
 *   node brand-create.mjs --shell-root /path/to/packages/desktop \
 *     --config /path/to/brand.json
 *
 * Node 18 以上が必要。外部依存なし。
 */

// 【補足】このファイルの役割: エージェント用スキル desktop-brand-builder（同ディレクトリの ../SKILL.md）
// から実行される CLI スクリプト。処理の流れ（main()）:
//   1. --shell-root で指定された packages/desktop が既にブランド化済みでないか確認（detectAlreadyBranded）
//   2. brand.json を読み込み検証し、appName / appId / artifactPrefix などを導出（loadConfig）
//   3. src-tauri/tauri.conf.json の productName・identifier・アップデーター設定を書き換え（patchTauriConfig）
//   4. `tauri icon` でアイコン一式を再生成（generateIcons）
//   5. bootstrap/index.html と bootstrap/bootstrap.js の "Qwen Code" 表記とロゴを差し替え（patchBootstrap）
//   6. 結果を JSON で標準出力へ出す（スキル側のエージェントがこれを読んで後続のビルドへ進む）
// 【補足】ファイルを直接書き換える破壊的な処理で、冪等ではない（同じツリーで 2 回実行しない前提）。
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';

// 【補足】brandId の形式: 英小文字で始まり、英小文字・数字・ハイフンのみ（例: acme-ai）。
// アプリ名やアーティファクト名の導出元になるため、ファイル名や識別子として安全な文字に限定している。
const BRAND_ID_RE = /^[a-z][a-z0-9-]*$/;
const USAGE =
  'Usage: node brand-create.mjs --shell-root /path/to/packages/desktop --config /path/to/brand.json';

// 【補足】`--name 値` 形式のコマンドライン引数から値を取り出す簡易パーサー。見つからなければ undefined。
function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// 【補足】エラーメッセージを標準エラーに出して終了コード 1 で即終了する。
// process.exit() するため、呼び出し側では以降の処理は実行されない（例外ではなくプロセス終了）。
function fail(message) {
  console.error(`brand-create: ${message}`);
  process.exit(1);
}

// 【補足】--shell-root を絶対パスに解決し、src-tauri/tauri.conf.json の存在で
// 本当に Tauri デスクトップパッケージかを確認する。
function shellRootFromArgs() {
  const value = argValue('--shell-root');
  if (!value) fail(USAGE);
  const shellRoot = resolve(value);
  if (!existsSync(join(shellRoot, 'src-tauri', 'tauri.conf.json'))) {
    fail(`desktop package not found: ${shellRoot}`);
  }
  return shellRoot;
}

// Common acronyms that should be fully capitalized in derived names.
// 導出される名前の中で、すべて大文字にすべき一般的な略語。
const ACRONYMS = new Set(['ai', 'api', 'cli', 'ide', 'sdk', 'ui', 'url']);

// 【補足】brandId をハイフンで分割し、各単語を先頭大文字（略語は全大文字）にした配列を返す。
// 例: "acme-ai" → ["Acme", "AI"]。appName（"Acme AI"）や artifactPrefix（"Acme-AI"）の既定値に使う。
function titleWords(brandId) {
  return brandId
    .split('-')
    .filter(Boolean)
    .map((part) =>
      ACRONYMS.has(part)
        ? part.toUpperCase()
        : part[0].toUpperCase() + part.slice(1),
    );
}

// 【補足】Tauri のバンドル識別子（identifier、Java のパッケージ名と同じ逆ドメイン形式）を導出する。
// website があればホスト名を逆順にして ".desktop" を付ける（例: https://www.acme.ai → "ai.acme.desktop"）。
// プロトコル省略（"acme.ai"）も受け付ける。URL として解釈できない・ドメインが 1 階層しかない場合は
// "app.<brandId>.desktop" にフォールバックする。
function deriveAppId(website, brandId) {
  if (website) {
    try {
      const withProtocol = website.includes('://')
        ? website
        : `https://${website}`;
      const host = new URL(withProtocol).hostname.replace(/^www\./, '');
      const parts = host.split('.').filter(Boolean);
      if (parts.length >= 2) {
        return `${parts.reverse().join('.')}.desktop`;
      }
    } catch {
      // Fall through to the deterministic fallback.
      // 下の決定的な（入力から常に同じ値になる）フォールバックへ進む。
    }
  }
  return `app.${brandId}.desktop`;
}

// 【補足】brand.json を読み込み、検証して正規化したブランド設定オブジェクトを返す。
// 検証内容: brandId の形式、logo が実在する画像ファイルか、updaterEndpoints が配列か、
// 独自アップデーターフィードには公開鍵（updaterPubkey）が必須か、appName が既定名と衝突しないか。
// いずれかに違反すると fail() で終了するので、ここを通過した時点ではまだ何もファイルを書き換えていない。
// 【補足】`input.brandId?.trim()` はオプショナルチェーン（brandId が無ければ undefined）。
// `?.trim() || undefined` は空文字列も「未指定」として扱うためのイディオム。
function loadConfig(path) {
  let input;
  try {
    input = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`cannot read brand config ${path}: ${error.message}`);
  }

  const brandId = input.brandId?.trim();
  const logo = input.logo ? resolve(input.logo) : undefined;

  if (!brandId || !BRAND_ID_RE.test(brandId)) {
    fail(`brandId must match ${BRAND_ID_RE}`);
  }
  if (!logo || !existsSync(logo) || !statSync(logo).isFile()) {
    fail(`logo must be an existing file path, got: ${input.logo}`);
  }
  const IMAGE_EXTS = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.svg',
    '.ico',
    '.webp',
  ]);
  const logoExt = extname(logo).toLowerCase();
  if (!IMAGE_EXTS.has(logoExt)) {
    fail(
      `logo must be an image file (.png/.jpg/.jpeg/.svg/.ico/.webp), got: ${input.logo}`,
    );
  }

  if (
    input.updaterEndpoints !== undefined &&
    !Array.isArray(input.updaterEndpoints)
  ) {
    fail(
      'updaterEndpoints must be a JSON array of endpoint URLs ' +
        '(omit it or use [] to disable in-app updates), got: ' +
        JSON.stringify(input.updaterEndpoints),
    );
  }
  const updaterEndpoints = input.updaterEndpoints ?? [];
  const updaterPubkey = input.updaterPubkey?.trim() || undefined;

  // When a brand supplies its own updater feed it MUST also supply the
  // matching signing pubkey. Using the official pubkey with a custom feed
  // (or no pubkey at all) would silently break in-app updates: the
  // updater verifies signatures against this key, so a mismatch means
  // every update check fails verification and the app can never update.
  //
  // 日本語
  // ブランドが独自のアップデーターフィード（更新配信元）を指定する場合は、対応する署名用公開鍵（pubkey）も
  // 必ず指定しなければならない。独自フィードに公式の公開鍵を使う（または公開鍵なし）と、アプリ内更新が
  // 何のエラー表示もなく壊れる。アップデーターはこの鍵で署名を検証するので、鍵が合わないと
  // すべての更新チェックが検証に失敗し、アプリは二度と更新できなくなる。
  if (updaterEndpoints.length > 0 && !updaterPubkey) {
    fail(
      'updaterEndpoints is non-empty but updaterPubkey is missing. ' +
        'Provide the base64 public key that matches your ' +
        'TAURI_SIGNING_PRIVATE_KEY so the updater can verify your feed.',
    );
  }

  const words = titleWords(brandId);
  const appName = input.appName?.trim() || words.join(' ');

  // The single-use guard (detectAlreadyBranded) keys on productName
  // changing away from the pristine default. If the brand's appName
  // equals that default, the guard never fires on run 1, so run 2
  // proceeds and doubles brand strings in bootstrap files. Reject this
  // at load time so the error is clear and no files are mutated.
  //
  // 日本語
  // 1 回限りの実行ガード（detectAlreadyBranded）は、productName が初期の既定値から変わったかどうかで判定している。
  // ブランドの appName がその既定値と同じだと、1 回目の実行後もガードが反応せず、2 回目の実行が進んで
  // bootstrap ファイル内のブランド文字列が二重に置換されてしまう。エラーを分かりやすくし、
  // どのファイルも書き換えないよう、設定読み込みの段階で拒否する。
  if (appName === 'Qwen Code Desktop') {
    fail(
      'appName must not be "Qwen Code Desktop" — that is the pristine ' +
        'shell default and would defeat the re-run guard. Choose a ' +
        'distinct name or use a different brandId.',
    );
  }

  // 【補足】artifactPrefix はこのスクリプト内ではファイルを書き換えず、最後の JSON 出力にだけ含まれる。
  // 【推測】SKILL.md の「Derived Defaults」に対応する報告用の値で、成果物名の参考情報。
  // SKILL.md の手順にもこの値でファイル名を変える処理は明記されていない。
  return {
    brandId,
    logo,
    website: input.website?.trim() || undefined,
    appName,
    appId: input.appId?.trim() || deriveAppId(input.website, brandId),
    artifactPrefix: input.artifactPrefix?.trim() || words.join('-'),
    updaterEndpoints,
    updaterPubkey,
  };
}

// 【補足】src-tauri/tauri.conf.json を読み込んでブランド情報で書き換え、同じパスに書き戻す。戻り値は設定ファイルのパス。
// 変更点: productName（アプリ表示名）、identifier（バンドル識別子）、bundle.shortDescription、
// plugins.updater の endpoints / pubkey、更新用アーティファクト生成の有無（bundle.createUpdaterArtifacts）。
function patchTauriConfig(shellRoot, brand) {
  const configPath = join(shellRoot, 'src-tauri', 'tauri.conf.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));

  config.productName = brand.appName;
  config.identifier = brand.appId;
  if (config.bundle) {
    config.bundle.shortDescription = `${brand.appName} desktop shell for the Qwen Code Web Shell`;
  }
  // A brand that supplies its own updater feed (or pubkey) needs a
  // plugins.updater section to apply it to. The pristine in-repo shell
  // always ships one, but a fork or hand-edited shell-root may not;
  // silently discarding the validated updater config while the success
  // JSON reports it as applied would ship a branded build that can
  // never update. Fail closed before any file is written.
  //
  // 日本語
  // 独自のアップデーターフィード（または公開鍵）を指定するブランドには、それを適用する plugins.updater セクションが必要。
  // リポジトリ内の初期状態のシェルには必ず含まれているが、フォークや手で編集した shell-root には無いことがある。
  // 検証済みのアップデーター設定を黙って捨てつつ、成功時の JSON では「適用済み」と報告してしまうと、
  // 二度と更新できないブランド版ビルドが出荷されてしまう。そのため、どのファイルも書き込む前に
  // 安全側に倒して（fail closed）失敗させる。
  if (
    (brand.updaterEndpoints.length > 0 || brand.updaterPubkey) &&
    !config.plugins?.updater
  ) {
    fail(
      'brand supplies updater config but the target tauri.conf.json has ' +
        'no plugins.updater section to apply it to',
    );
  }
  // A branded build must never poll the official updater feed, and the
  // official feed must never update a branded build. Empty endpoints
  // disable in-app updates unless the brand supplies its own feed.
  // When endpoints are cleared we must also disable createUpdaterArtifacts
  // and remove the official pubkey so the Tauri bundler does not attempt
  // to produce signed updater artifacts that no feed will serve.
  //
  // 日本語
  // ブランド版ビルドが公式のアップデーターフィードを問い合わせてはならないし、公式フィードがブランド版を
  // 更新してもならない。endpoints を空にすると、ブランドが独自フィードを指定しない限りアプリ内更新は無効になる。
  // endpoints を空にする場合は、createUpdaterArtifacts も無効化し、公式の公開鍵も取り除く必要がある。
  // そうしないと Tauri のバンドラーが、どのフィードからも配信されない署名付き更新用アーティファクトを作ろうとする。
  if (config.plugins?.updater) {
    config.plugins.updater.endpoints = brand.updaterEndpoints;
    if (brand.updaterEndpoints.length === 0) {
      // Keep pubkey as an empty string rather than deleting it: the
      // tauri-plugin-updater schema declares `pubkey: String` with no
      // serde default, so removing the field causes deserialization to
      // fail at startup. An empty string is harmless when endpoints is
      // also empty (no update check will run).
      //
      // 日本語
      // pubkey は削除せず空文字列のまま残す。tauri-plugin-updater のスキーマは `pubkey: String` を
      // serde のデフォルト値なしで宣言しているため、フィールドを消すと起動時のデシリアライズに失敗する。
      // endpoints も空なら更新チェックは実行されないので、空文字列でも害はない。
      config.plugins.updater.pubkey = '';
    } else if (brand.updaterPubkey) {
      // A brand supplying its own feed must pair it with the matching
      // signing pubkey. loadConfig enforces this invariant.
      //
      // 日本語
      // 独自フィードを指定するブランドは、対応する署名用公開鍵と組にしなければならない。
      // この不変条件（invariant）は loadConfig が保証している。
      config.plugins.updater.pubkey = brand.updaterPubkey;
    }
  }
  if (brand.updaterEndpoints.length === 0 && config.bundle) {
    config.bundle.createUpdaterArtifacts = false;
  }

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return configPath;
}

function resolveTauriCli(shellRoot) {
  // Resolve the Tauri CLI entry point directly so the logo path never
  // passes through a command interpreter. This eliminates shell injection
  // via crafted filenames (e.g. $(cmd) or `cmd` in the path).
  //
  // 日本語
  // Tauri CLI のエントリーポイントを直接解決し、ロゴのパスがコマンドインタープリター（シェル）を
  // 一切経由しないようにする。これにより、細工したファイル名（パス中の $(cmd) や `cmd` など）による
  // シェルインジェクションを排除できる。
  // 【補足】createRequire に shell-root の package.json を渡すことで、そのパッケージの node_modules から
  // @tauri-apps/cli を解決する。見つからなければ null を返し、呼び出し側は npx にフォールバックする。
  try {
    const require = createRequire(join(shellRoot, 'package.json'));
    return require.resolve('@tauri-apps/cli/tauri.js');
  } catch {
    return null;
  }
}

function generateIcons(shellRoot, brand) {
  // Invoke the Tauri CLI directly via Node so the logo path is passed as
  // a plain argv element — no shell interpretation, no quoting games.
  //
  // 日本語
  // Tauri CLI を Node 経由で直接起動し、ロゴのパスを単なる argv の要素として渡す。
  // シェルによる解釈もクォートの工夫も不要になる。
  // 【補足】spawnSync は同期的に子プロセスを実行して終了を待つ（Java の ProcessBuilder + waitFor に相当）。
  // shell オプションを指定していないので引数はそのまま渡る。stdio: 'inherit' で子の出力を親の端末にそのまま流す。
  // 戻り値の文字列（どのようにアイコンを生成したか）は最終 JSON の icons フィールドに入る。
  const tauriCli = resolveTauriCli(shellRoot);
  const result = tauriCli
    ? spawnSync(process.execPath, [tauriCli, 'icon', brand.logo], {
        cwd: shellRoot,
        stdio: 'inherit',
      })
    : spawnSync('npx', ['--yes', '@tauri-apps/cli', 'icon', brand.logo], {
        cwd: shellRoot,
        stdio: 'inherit',
      });
  if (result.status === 0) {
    return 'regenerated via tauri icon';
  }
  // Fallback: keep the build moving but report what actually happened.
  // フォールバック: ビルドは続行させつつ、実際に何が起きたかを報告する。
  const logoExt = extname(brand.logo).toLowerCase();
  if (logoExt === '.png') {
    copyFileSync(brand.logo, join(shellRoot, 'src-tauri', 'icons', 'icon.png'));
    console.warn(
      'brand-create: WARNING: `tauri icon` failed; only icons/icon.png was ' +
        'replaced (other sizes still show the Qwen Code logo). Regenerate ' +
        'with: npx --yes @tauri-apps/cli icon <logo>',
    );
    return 'fallback: icon.png only';
  }
  // Non-PNG logo and tauri icon failed — nothing was replaced.
  // ロゴが PNG ではなく、tauri icon も失敗した場合 — 何も置き換えていない。
  console.warn(
    `brand-create: WARNING: \`tauri icon\` failed and the logo is not PNG ` +
      `(${logoExt}); no icon files were replaced. Convert the logo to PNG ` +
      `and re-run: npx --yes @tauri-apps/cli icon <logo>`,
  );
  return 'fallback: no icons replaced';
}

// 【補足】起動画面（bootstrap/ ディレクトリ: Tauri が Web Shell を立ち上げるまで表示する HTML/JS）を
// ブランド化する。ロゴを bootstrap/brand-logo.<拡張子> としてコピーし、index.html と bootstrap.js 内の
// "Qwen Code" をブランドの appName に置換する（index.html ではロゴ参照も差し替える）。
// 戻り値は実際に内容が変わったファイル名の配列（最終 JSON の bootstrapPatched）。
// 【補足】置換は単純な文字列一致なので、元の "Qwen Code" リテラルが残っていることが前提。
// 2 回実行すると壊れるのはこのため（detectAlreadyBranded と loadConfig の既定名チェックで防いでいる）。
function patchBootstrap(shellRoot, brand) {
  const bootstrapDir = join(shellRoot, 'bootstrap');
  const logoExt = extname(brand.logo).toLowerCase() || '.png';
  const brandLogoName = `brand-logo${logoExt}`;
  copyFileSync(brand.logo, join(bootstrapDir, brandLogoName));

  // Build content safe to splice into the single-quoted JS string literals
  // of bootstrap.js. JSON.stringify escapes backslashes, newlines and other
  // control characters, not just quotes; then strip the surrounding double
  // quotes and escape single quotes for the single-quoted context. Escaping
  // single quotes alone is insufficient: an appName ending in a backslash
  // (e.g. "Bob's App\") would otherwise escape the literal's closing quote.
  //
  // 日本語
  // bootstrap.js のシングルクォート文字列リテラルに埋め込んでも安全な文字列を作る。JSON.stringify は
  // クォートだけでなくバックスラッシュ・改行・その他の制御文字もエスケープする。その後、両端の
  // ダブルクォートを取り除き、シングルクォート文脈向けにシングルクォートをエスケープする。
  // シングルクォートのエスケープだけでは不十分: appName がバックスラッシュで終わる場合
  // （例: "Bob's App\"）、それがリテラルの閉じクォートをエスケープしてしまう。
  const appNameJsSafe = JSON.stringify(brand.appName)
    .slice(1, -1)
    .replace(/'/g, "\\'");

  // index.html splices appName into text content (<title>, <h1>, <h2>)
  // and double-quoted attributes (alt="..."), so it must be HTML-escaped:
  // a raw `<` would start an unknown element and a raw `"` would
  // terminate an attribute mid-value. Escape `&` first so the entities
  // introduced by the later replacements are not double-escaped.
  //
  // 日本語
  // index.html は appName をテキスト内容（<title>, <h1>, <h2>）とダブルクォートの属性値（alt="..."）に
  // 埋め込むので、HTML エスケープが必要。生の `<` は未知の要素の開始と解釈され、生の `"` は属性値を
  // 途中で終わらせてしまう。後続の置換で導入されるエンティティが二重エスケープされないよう、`&` を最初に置換する。
  const appNameHtmlSafe = brand.appName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const patched = [];
  for (const file of ['index.html', 'bootstrap.js']) {
    const filePath = join(bootstrapDir, file);
    if (!existsSync(filePath)) continue;
    let text = readFileSync(filePath, 'utf8');
    const before = text;
    // Use function replacers to avoid `$` pattern interpretation
    // (e.g. `$&` in the replacement string would expand to the matched text).
    //
    // 日本語
    // `$` パターンの解釈を避けるため、置換には関数（replacer）を使う
    // （例: 置換文字列中の `$&` はマッチしたテキストに展開されてしまう）。
    if (file === 'bootstrap.js') {
      // JS file: appName appears inside single-quoted string literals,
      // so it must be fully JS-literal-escaped (quotes, backslashes,
      // newlines); see appNameJsSafe above.
      //
      // 日本語
      // JS ファイル: appName はシングルクォートの文字列リテラル内に現れるので、JS リテラルとして完全に
      // エスケープ（クォート・バックスラッシュ・改行）する必要がある。上の appNameJsSafe を参照。
      text = text.replaceAll('Qwen Code', () => appNameJsSafe);
    } else {
      // HTML file: splice the HTML-escaped form; see appNameHtmlSafe.
      // HTML ファイル: HTML エスケープ済みの形を埋め込む。appNameHtmlSafe を参照。
      text = text.replaceAll('Qwen Code', () => appNameHtmlSafe);
    }
    if (file === 'index.html') {
      text = text.replaceAll('qwen-code-logo.svg', () => brandLogoName);
    }
    if (text !== before) {
      writeFileSync(filePath, text);
      patched.push(file);
    }
  }
  return patched;
}

// 【補足】shell-root が既にブランド化済みかを tauri.conf.json の productName で判定する。
// 設定ファイルが読めない場合は false（未ブランド扱い）を返し、後続の処理側でエラーにさせる。
function detectAlreadyBranded(shellRoot) {
  const configPath = join(shellRoot, 'src-tauri', 'tauri.conf.json');
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    // The pristine shell always ships productName === 'Qwen Code Desktop'.
    // If it has already been changed, this tree was branded before and
    // re-running would produce stale results (bootstrap patches key on
    // the original literals, pubkey/endpoints mutations are not reversible).
    //
    // 日本語
    // 初期状態のシェルは必ず productName === 'Qwen Code Desktop' で出荷されている。
    // これが既に変わっていれば、このツリーは以前にブランド化済みであり、再実行すると古い結果が混ざる
    // （bootstrap のパッチは元のリテラルを手がかりにしており、pubkey/endpoints の変更は元に戻せない）。
    return config.productName && config.productName !== 'Qwen Code Desktop';
  } catch {
    return false;
  }
}

function main() {
  const configPath = argValue('--config');
  if (!configPath) fail(USAGE);
  const shellRoot = shellRootFromArgs();

  if (detectAlreadyBranded(shellRoot)) {
    fail(
      'this shell-root appears to be already branded (productName is no ' +
        'longer "Qwen Code Desktop"). brand-create is not idempotent — ' +
        'start from a fresh clone for each brand.',
    );
  }

  const brand = loadConfig(resolve(configPath));

  // 【補足】ここから実際のファイル書き換え。順序は tauri.conf.json → アイコン → bootstrap。
  // 途中で失敗しても書き換え済みのファイルは元に戻らない（ロールバック処理はない）。
  const configPathPatched = patchTauriConfig(shellRoot, brand);
  const iconResult = generateIcons(shellRoot, brand);
  const bootstrapFiles = patchBootstrap(shellRoot, brand);

  console.log(
    JSON.stringify(
      {
        brandId: brand.brandId,
        appName: brand.appName,
        appId: brand.appId,
        artifactPrefix: brand.artifactPrefix,
        updaterEndpoints: brand.updaterEndpoints,
        tauriConfig: configPathPatched,
        icons: iconResult,
        bootstrapPatched: bootstrapFiles,
      },
      null,
      2,
    ),
  );
}

main();

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Two agreements nothing else in the suite reads, all of which fail green.
//
// 1. `scripts/check-desktop-isolation.js` keeps a `nativePrefixes` list, and
//    the root workspace manifests keep a `!packages/*` negation per native
//    package. Those two lists are maintained by hand on opposite sides of the
//    same invariant, so a rename that moves one and not the other leaves the
//    guard matching nothing while it still prints "passed".
//    `packages/desktop-shell` -> `packages/desktop` is exactly that rename, and
//    `'packages/desktop'` had to be added to `nativePrefixes` by hand for the
//    guard to keep covering the package. Deleting the added line changes
//    neither the guard's output nor its exit code, so only this file notices.
//
// 2. The Desktop release gate must agree on the crate directory across its
//    presence guard, cache and working directories, and retain release tests.
//
// The npm/pnpm mirror of the negation list is already pinned by
// `package-scripts.test.js` ("mirrors the npm workspace boundaries in
// pnpm-workspace.yaml"), so these tests read `package.json` only.
//
// 日本語
// テストスイートの他のどこも読んでいない 2 つの取り決めがあり、どれも壊れても「緑のまま（fail green）」
// になる。
//
// 1. `scripts/check-desktop-isolation.js` は `nativePrefixes` リストを持ち、ルートのワークスペース
//    マニフェスト（package.json）はネイティブパッケージごとに `!packages/*` の否定エントリを持つ。
//    この 2 つのリストは同じ不変条件の両側で手作業で管理されているので、片方だけを動かすリネームを
//    すると、ガードは何にも一致しないまま "passed" と出力し続ける。
//    `packages/desktop-shell` -> `packages/desktop` はまさにそのリネームで、ガードがこのパッケージを
//    対象にし続けるには `'packages/desktop'` を手作業で `nativePrefixes` に追加する必要があった。
//    追加した行を消してもガードの出力も終了コードも変わらないので、気付けるのはこのファイルだけ。
//
// 2. Desktop のリリースゲートは、存在確認ガード・キャッシュ・作業ディレクトリのすべてでクレート
//    （Rust のパッケージ単位 = crate）のディレクトリについて一致し、かつリリーステストを維持しなければならない。
//
// 否定リストの npm/pnpm 間の一致は既に `package-scripts.test.js`（"mirrors the npm workspace
// boundaries in pnpm-workspace.yaml"）で固定されているので、ここでは `package.json` だけを読む。
//
// 【補足】このファイルの役割: デスクトップアプリ（Tauri = Rust + Web 技術のデスクトップアプリ基盤、
// packages/desktop）を npm ワークスペースから隔離する仕組みと、デスクトップのリリースワークフロー
// （.github/workflows/desktop-release.yml ほか）の設定を検証するメタテスト。
// ネイティブパッケージがルートのワークスペースに入ると、通常の `npm install` で Rust ツールチェーン等が
// 必要になり、CLI 開発者の環境が壊れるため隔離している。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

// The script runs `npm query` and calls `process.exit` at import time, so it
// cannot be imported for its list; parse the literal instead. Line comments are
// stripped first so prose inside the array cannot contribute an entry.
// このスクリプトは import 時に `npm query` を実行して `process.exit` を呼ぶので、リストを得るために
// import することはできない。代わりに配列リテラルを文字列として解析する。配列内の説明文が
// エントリとして拾われないよう、先に行コメントを取り除く。
function nativePrefixesFromSource(source) {
  const array = /const nativePrefixes = \[([\s\S]*?)\n\];/u.exec(source);
  if (!array) {
    throw new Error(
      'scripts/check-desktop-isolation.js no longer declares `const nativePrefixes = [...]`; update this parser.',
    );
  }
  return [...array[1].replace(/\/\/[^\n]*/gu, '').matchAll(/'([^']+)'/gu)].map(
    (match) => match[1],
  );
}

// A hand-copied duplicate of the rule `isNativeLocation` implements in
// `scripts/check-desktop-isolation.js`, used below to check the prefix *data*.
// Only the array literal is read back from the script, not the rule, so a
// change to the script's rule does not fail here -- update this copy by hand.
// `scripts/check-desktop-isolation.js` の `isNativeLocation` が実装する規則の手作業コピーで、
// 下でプレフィックスの「データ」を検証するために使う。スクリプトから読み戻すのは配列リテラルだけで
// 規則は読まないので、スクリプト側の規則を変えてもここは失敗しない — このコピーを手で更新すること。
// 【補足】規則: 場所がプレフィックスと完全一致するか、`プレフィックス/` で始まればネイティブとみなす。
const isNativeLocation = (location, prefixes) =>
  prefixes.some(
    (prefix) => location === prefix || location.startsWith(`${prefix}/`),
  );

// 【補足】以下はモジュール読み込み時に一度だけ用意する共有データ:
// - nativePrefixes: ガードスクリプトが「ネイティブ」とみなすパスの一覧
// - npmNegations: package.json の workspaces のうち '!' で始まる除外エントリ（'!' は外す）
// - ci / desktop / release: 各ワークフロー YAML をパースしたオブジェクト
// - stepNamed: desktop_shell ジョブのステップを name、または uses（アクション名）で探すヘルパー
const nativePrefixes = nativePrefixesFromSource(
  read('scripts', 'check-desktop-isolation.js'),
);
const npmNegations = JSON.parse(read('package.json'))
  .workspaces.filter(
    (entry) => typeof entry === 'string' && entry.startsWith('!'),
  )
  .map((entry) => entry.slice(1));

const ci = parseYaml(read('.github', 'workflows', 'ci.yml'));
const desktop = parseYaml(
  read('.github', 'workflows', 'desktop-packaging-check.yml'),
);
const release = parseYaml(read('.github', 'workflows', 'desktop-release.yml'));
const desktopJob = release.jobs.desktop_shell;
const stepNamed = (name) =>
  desktopJob.steps.find((step) => step.name === name) ??
  desktopJob.steps.find((step) => String(step.uses ?? '').includes(name));

// 【補足】AppImage（Linux の単一ファイル形式アプリ）を作るリリースの 2 つの leg（x86_64 と aarch64）で、
// 除外設定込みのビルドスクリプト run-appimage-build.sh を経由してビルドしていることを確認する。
// rpm でない Ubuntu の leg がちょうどこの 2 つであることも確認し、leg の追加漏れを防ぐ。
it('applies the linuxdeploy exclusions on both AppImage release legs', () => {
  const { steps, strategy } = release.jobs.build;
  const command = steps.find(
    (step) => step.name === 'Build desktop installers',
  ).run;
  const appImageLegs = strategy.matrix.include.filter((leg) =>
    leg.tauri_args.includes('--bundles appimage,deb'),
  );

  expect(appImageLegs.map((leg) => leg.rust_target)).toEqual([
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
  ]);
  expect(
    strategy.matrix.include.filter(
      (leg) => leg.os.startsWith('ubuntu') && leg.rpm === 'false',
    ),
  ).toEqual(appImageLegs);
  expect(command).toContain(
    `if [ "$RUNNER_OS" = 'Linux' ] && [ '\${{ matrix.rpm }}' = 'false' ]; then\n` +
      '  bash scripts/run-appimage-build.sh npm run tauri -- build "${args[@]}"',
  );
});

describe('desktop rpm build-root dependencies', () => {
  // 【補足】EPEL（RHEL 系の追加パッケージリポジトリ）の rpm を固定 URL からダウンロードし、
  // SHA-256 ハッシュを検証してからインストールする順序（curl → sha256sum → dnf install）を確認する。
  // サプライチェーン攻撃（改ざんされたパッケージ）対策。
  it('checks a versioned EPEL release before installing it', () => {
    const install = release.jobs.build.steps.find(
      (step) => step.name === 'Install rpm build-root dependencies',
    );
    const source = install.run;
    const download = source.match(/curl[^\n]+ '(https:\/\/[^']+)'/);
    expect(download).not.toBeNull();
    // Re-derive both literals from the real RPM (`sha256sum <rpm>`) whenever
    // the versioned filename moves; nothing offline can prove they agree.
    // 版付きファイル名が変わったら、両方のリテラルを実物の RPM（`sha256sum <rpm>`）から導出し直すこと。
    // オフラインでは両者が一致していることを証明する手段が無い。
    expect(download[1]).toBe(
      'https://dl.fedoraproject.org/pub/epel/10/Everything/x86_64/Packages/e/epel-release-10-9.el10_3.noarch.rpm',
    );
    expect(source).toContain(
      'f567aa5c3cde55f579ba5c41c79df97da692a391efddd14b123a4eec0824fbc0',
    );
    const filename = new URL(download[1]).pathname.split('/').pop();
    expect(source).toContain(`epel_rpm="$RUNNER_TEMP/${filename}"`);
    expect(source).toMatch(
      /echo '[0-9a-f]{64} {2}'"\$epel_rpm" \| sha256sum -c -/,
    );
    expect(source).toContain('set -euo pipefail');
    expect(source.indexOf('sha256sum -c -')).toBeGreaterThan(
      source.indexOf('curl '),
    );
    expect(source.indexOf('dnf install -y "$epel_rpm"')).toBeGreaterThan(
      source.indexOf('sha256sum -c -'),
    );
  });

  // 【補足】RPM 系コンテナでパッケージ化したアプリのスモークテスト（起動確認）が、Xvfb（仮想 X サーバー）
  // が無い環境でも weston（Wayland コンポジター）+ Xwayland で動く構成になっているかを細かく検証する。
  // 起動順序や環境変数のずれはリリース実行時にしか表面化しないため、文字列の位置関係まで固定している。
  it('keeps the smoke runnable on rpm roots without Xvfb', () => {
    const install = release.jobs.build.steps.find(
      (step) => step.name === 'Install rpm build-root dependencies',
    );
    // The display server a leg can install is a matrix property: EPEL, which
    // supplies weston, is only enabled on the leg that has no Xvfb.
    // leg がインストールできる表示サーバーはマトリクスのプロパティで決まる: weston を提供する EPEL は
    // Xvfb の無い leg でだけ有効になっている。
    const displays = Object.fromEntries(
      release.jobs.build.strategy.matrix.include.map((leg) => [
        leg.name,
        leg.display,
      ]),
    );
    expect(displays['Linux x64 (rpm, Fedora 44)']).toBe('xvfb');
    expect(displays['Linux x64 (rpm, RHEL 10)']).toBe('weston');

    // Fedora 44 ships weston from its own updates repo, so "weston ⇒ EPEL" is
    // not the rule; the rule is that a non-Fedora root taking the weston arm
    // has the EPEL bootstrap above enabled. Read the coupling from the matrix
    // so a new leg with `display: 'weston'` and `epel: 'false'` turns this red
    // instead of dying at `dnf install` in a release run.
    // Fedora 44 は自前の updates リポジトリから weston を提供するので、「weston ⇒ EPEL」が規則ではない。
    // 規則は「weston の分岐を通る Fedora 以外のルートでは、上の EPEL の導入が有効になっていること」。
    // この結び付きをマトリクスから読み取ることで、`display: 'weston'` かつ `epel: 'false'` の新しい leg を
    // 足した場合に、リリース実行の `dnf install` で落ちるのではなく、このテストが赤になる。
    const containerLegs = release.jobs.build.strategy.matrix.include.filter(
      (leg) => leg.container,
    );
    expect(containerLegs.length).toBeGreaterThan(0);
    for (const leg of containerLegs) {
      expect(['xvfb', 'weston']).toContain(leg.display);
      if (
        leg.display !== 'xvfb' &&
        !String(leg.artifact_suffix).includes('fedora')
      ) {
        expect(leg.epel).toBe('true');
      }
    }

    // Bound the shared package list by the arm switch that follows it, not by
    // a prose comment: rewording the comment must not move the bound.
    // 共通パッケージ一覧の範囲は、説明コメントではなく直後の分岐（case 文）で区切る:
    // コメントの言い回しを変えても範囲が動いてはならない。
    const switchAt = install.run.indexOf("case '${{ matrix.display }}' in");
    expect(switchAt).toBeGreaterThan(-1);
    const sharedInstalls = install.run
      .slice(0, switchAt)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(sharedInstalls).not.toContain('Xvfb');
    // Each arm is bounded by its own pattern and terminating `;;`, so another
    // `case`/`if` above cannot re-point the slice.
    // 各分岐は自分のパターンと終端の `;;` で区切るので、上にある別の `case`/`if` が切り出し位置を
    // ずらすことはできない。
    const installArm = (pattern) => {
      const start = install.run.indexOf(`\n  ${pattern})`, switchAt);
      expect(start).toBeGreaterThan(switchAt);
      const end = install.run.indexOf(';;', start);
      expect(end).toBeGreaterThan(start);
      return install.run.slice(start, end);
    };
    const xvfbArm = installArm('xvfb');
    const westonArm = installArm('weston');
    expect(xvfbArm).toContain('xorg-x11-server-Xvfb');
    expect(xvfbArm).not.toContain('weston');
    expect(westonArm).toContain('weston xorg-x11-server-Xwayland');
    expect(westonArm).not.toContain('xorg-x11-server-Xvfb');
    // An unrecognised `matrix.display` must fail closed: defaulting it to the
    // weston arm installs packages the root may have no repository for.
    // 認識できない `matrix.display` は安全側に失敗（fail closed）しなければならない: weston の分岐を
    // 既定にすると、そのルートにリポジトリが無いかもしれないパッケージをインストールしようとする。
    const fallbackArm = installArm('*');
    expect(fallbackArm).toContain('exit 1');

    const smoke = release.jobs.build.steps.find(
      (step) =>
        step.name === 'Smoke packaged application' &&
        String(step.if).includes("runner.os == 'Linux'"),
    );
    expect(smoke.run).toContain('command -v xvfb-run');
    expect(smoke.run).not.toContain('GDK_BACKEND=dummy');
    // Both arms must run the same smoke under the step's own -e -u -o pipefail;
    // a function shipped through `declare -f` into a child shell drops them.
    // 両方の分岐が、ステップ自身の -e -u -o pipefail のもとで同じスモークを実行しなければならない。
    // `declare -f` で子シェルに送った関数は、これらの設定を失う。
    expect(smoke.run).not.toContain('declare -f');
    expect(
      smoke.run.match(/npm run smoke:packaged -- "\$executable"/gu),
    ).toHaveLength(2);

    // The compositor socket the step exports has to be the one weston opens,
    // and the export has to precede the launch: Xwayland reads its own
    // environment at startup.
    // ステップが export するコンポジターのソケットは weston が開くものと同じでなければならず、
    // export は起動より前に置く必要がある: Xwayland は起動時に自分の環境変数を読むため。
    const socket = /--socket=(\S+)/u.exec(smoke.run)?.[1];
    expect(socket).toBeTruthy();
    // Without this flag weston finds no DRM device in the container and the
    // leg dies in a release run, where nothing else reads this step.
    // このフラグが無いと weston はコンテナ内で DRM デバイス（GPU）を見つけられず、leg はリリース実行で
    // 落ちる。そこではこのステップを読む他の仕組みは無い。
    expect(smoke.run).toContain(
      `weston --backend=headless-backend.so --socket=${socket}`,
    );
    expect(smoke.run).toContain('XDG_RUNTIME_DIR');
    const waylandExport = `export WAYLAND_DISPLAY=${socket}`;
    expect(smoke.run).toContain(waylandExport);
    expect(smoke.run.indexOf(waylandExport)).toBeLessThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // Xwayland must not start before its compositor exists, so the weston
    // readiness wait has to sit between the two launches.
    // Xwayland はコンポジターが存在する前に起動してはならないので、weston の準備完了待ちは
    // 2 つの起動の間に置く必要がある。
    const westonWait = `wait_for_socket "$XDG_RUNTIME_DIR/${socket}" weston`;
    expect(smoke.run).toContain(westonWait);
    expect(smoke.run.indexOf(westonWait)).toBeGreaterThan(
      smoke.run.indexOf('weston_pid=$!'),
    );
    expect(smoke.run.indexOf(westonWait)).toBeLessThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // Both daemons have to be reaped, or the runner hangs on the sockets.
    // 両方のデーモンを終了・回収しないと、ランナーがソケットを掴んだまま止まる。
    expect(smoke.run).toContain("trap 'kill ${xwayland_pid:-} $weston_pid");

    // A timed-out wait must fail the step: `[ -S ... ] && break` is exempt
    // from `set -e`, so a helper that only prints would blame the app.
    // 待ちがタイムアウトしたらステップを失敗させなければならない: `[ -S ... ] && break` は
    // `set -e` の対象外なので、表示するだけのヘルパーだと、失敗をアプリのせいにしてしまう。
    const helper = /wait_for_socket\(\) \{([\s\S]*?)\n\}/u.exec(smoke.run);
    expect(helper).not.toBeNull();
    expect(helper[1]).toContain('return 1');

    // The display Xwayland serves, the socket the step waits on and the
    // DISPLAY the app receives must all name the same number.
    // Xwayland が提供するディスプレイ番号、ステップが待つソケット、アプリが受け取る DISPLAY は、
    // すべて同じ番号でなければならない。
    const display = /Xwayland :(\d+)/u.exec(smoke.run)?.[1];
    expect(display).toBeTruthy();
    expect(smoke.run).toContain(`wait_for_socket /tmp/.X11-unix/X${display}`);
    const displayExport = `export DISPLAY=:${display}`;
    expect(smoke.run).toContain(displayExport);
    expect(smoke.run.indexOf(displayExport)).toBeGreaterThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // With both displays exported GTK3 prefers Wayland, which would leave the
    // X11 bridge above unused; the app has to be pinned to it.
    // 両方のディスプレイを export すると GTK3 は Wayland を優先し、上の X11 ブリッジが使われなくなる。
    // アプリを X11 に固定しなければならない。
    expect(smoke.run.indexOf('export GDK_BACKEND=x11')).toBeGreaterThan(
      smoke.run.indexOf('Xwayland :'),
    );
  });
});

// 【補足】取り決め 1 の検証: nativePrefixes と package.json の否定エントリが互いを覆っていること。
describe('desktop isolation guard — nativePrefixes coverage', () => {
  // 【補足】否定エントリのそれぞれが、nativePrefixes のどれかに一致すること。
  it('matches every negated native workspace entry', () => {
    expect(npmNegations.length).toBeGreaterThan(0);
    for (const location of npmNegations) {
      expect(
        isNativeLocation(location, nativePrefixes),
        `package.json negates !${location}, but no nativePrefixes entry matches it under the script's rule, so check-desktop-isolation.js would not recognise the package if it re-entered the workspace set. nativePrefixes: ${JSON.stringify(nativePrefixes)}`,
      ).toBe(true);
    }
  });

  it('negates every native prefix that exists on disk', () => {
    // Keyed on the manifest, not the directory: `packages/*` only makes a
    // directory a workspace member if it holds a package.json, while ignored
    // build residue (node_modules, src-tauri/target) survives a branch switch
    // under a path that is no longer a package at all.
    // ディレクトリではなくマニフェスト（package.json）の有無で判断する: `packages/*` がディレクトリを
    // ワークスペースのメンバーにするのは package.json がある場合だけ。一方、無視されたビルドの残骸
    // （node_modules, src-tauri/target）はブランチを切り替えても、もはやパッケージではないパスに残り続ける。
    const onDisk = nativePrefixes.filter((prefix) =>
      existsSync(join(root, prefix, 'package.json')),
    );
    // Without this the test would also pass on a tree where the package moved
    // and no prefix resolved at all.
    // これが無いと、パッケージが移動してどのプレフィックスも実在しないツリーでもテストが通ってしまう。
    expect(onDisk).toContain('packages/desktop');
    for (const prefix of onDisk) {
      expect(
        npmNegations,
        `${prefix} holds a package.json but the root manifest does not negate it, so \`packages/*\` pulls it into the root npm workspace set.`,
      ).toContain(prefix);
    }
  });

  it('keeps the pre-rename tripwire, which has no negation to mirror', () => {
    // Recorded intent: docs/design/9152-architecture-invariant-classification.md
    // ("fails if `packages/desktop` or `packages/desktop-shell` re-enters the
    // root npm workspace set"). The coverage assertions above are deliberately
    // superset-shaped so this entry, which nothing negates, stays legal.
    // 記録された意図: docs/design/9152-architecture-invariant-classification.md
    // （「`packages/desktop` または `packages/desktop-shell` がルートの npm ワークスペースに再び入ったら
    // 失敗する」）。上の網羅性チェックは意図的に「上位集合」の形にしてあり、何も否定していない
    // この旧名エントリ（罠線 = tripwire）が許容されるようにしている。
    expect(nativePrefixes).toContain('packages/desktop-shell');
    // The manifest, not the directory: ignored build residue under the old
    // path survives a branch switch and is not the re-entry this pins.
    // ディレクトリではなくマニフェストで判断する: 旧パス配下に残った無視対象のビルド残骸はブランチを
    // 切り替えても残るが、それはここで固定したい「再参入」ではない。
    expect(
      existsSync(join(root, 'packages', 'desktop-shell', 'package.json')),
      'packages/desktop-shell holds a package.json again, so `packages/*` pulls the pre-rename path back into the root npm workspace set.',
    ).toBe(false);
  });
});

// 【補足】取り決め 2 の検証: desktop-release.yml の desktop_shell ジョブで、クレートのパスが
// ガード・エラーメッセージ・rust-cache・working-directory のすべてで一致していること等。
describe('desktop_shell CI job — the crate path agrees with itself', () => {
  const filterStep = desktopJob.steps.find((step) => step.id === 'filter');
  const filterRun = String(filterStep?.run ?? '');

  // 【補足】Cargo.toml が無ければ `exit 1` するガードの本体が残っていること（黙ってスキップしない）。
  it('fails when the release commit does not contain the desktop crate', () => {
    const guardBody =
      /! -f \S+\/src-tauri\/Cargo\.toml \]\]; then\n([\s\S]*?)\n[ \t]*fi/u.exec(
        filterRun,
      )?.[1];
    expect(
      guardBody,
      'the Cargo.toml guard lost its `if ...; then ... fi` body',
    ).toBeDefined();
    expect(
      guardBody,
      'a release commit without the desktop crate must fail the gate',
    ).toMatch(/^\s*exit 1\s*$/mu);
  });

  it('names one existing crate directory in every step', () => {
    const guardPath = /! -f (\S+)\/src-tauri\/Cargo\.toml/u.exec(
      filterRun,
    )?.[1];
    // The error names the crate's src-tauri, not the package directory.
    // エラーメッセージはパッケージのディレクトリではなく、クレートの src-tauri を名指しする。
    // 【補足】そのため末尾の /src-tauri を取り除いてから比較している。
    const noticePath = /::error::(\S+) is absent from the release commit/u
      .exec(filterRun)?.[1]
      .replace(/\/src-tauri$/u, '');

    const rustCache = stepNamed('Swatinem/rust-cache');
    const cacheRoot = /^(.+?)\/src-tauri -> /u.exec(
      String(rustCache?.with?.workspaces ?? ''),
    )?.[1];

    const workingDirs = desktopJob.steps
      .map((step) => step['working-directory'])
      .filter((value) => value !== undefined)
      .map(String);

    const sites = {
      'Cargo.toml guard': guardPath,
      'guard ::error::': noticePath,
      'rust-cache workspaces': cacheRoot,
      ...Object.fromEntries(
        workingDirs.map((dir, index) => [`working-directory[${index}]`, dir]),
      ),
    };

    // Every site must resolve; an undefined one means the parser fell behind a
    // rewrite of the workflow, which must not read as agreement.
    // すべての箇所が値を解決できなければならない。undefined があるのはワークフローの書き換えに
    // パーサーが追いついていないということで、それを「一致」とみなしてはならない。
    // 【補足】その後、Set で重複を除いた要素数が 1（= 全箇所が同じパス）であることを確認する。
    for (const [site, value] of Object.entries(sites)) {
      expect(
        value,
        `could not read the crate directory out of ${site}`,
      ).toBeDefined();
    }
    expect(
      new Set(Object.values(sites)).size,
      JSON.stringify(sites, null, 2),
    ).toBe(1);

    const crateDir = sites['Cargo.toml guard'];
    expect(
      existsSync(join(root, crateDir, 'src-tauri', 'Cargo.toml')),
      `${crateDir}/src-tauri/Cargo.toml does not exist, so the release gate cannot test the desktop crate.`,
    ).toBe(true);
  });

  // 【補足】デスクトップのジョブは PR ごとには走らせず（重いため）、毎日の定期実行か手動実行で
  // dry_run としてリリースワークフローを呼び出す構成であることを確認する。
  it('runs daily or manually without registering PR desktop jobs', () => {
    expect(ci.jobs.desktop_shell).toBeUndefined();
    expect(desktop.jobs.desktop_shell).toBeUndefined();
    expect(desktop.jobs.package.uses).toBe(
      './.github/workflows/desktop-release.yml',
    );
    expect(desktop.jobs.package.with.dry_run).toBe(true);
    expect(Object.keys(desktop.on).sort()).toEqual([
      'schedule',
      'workflow_dispatch',
    ]);
    expect(desktop.on.schedule).toEqual([{ cron: '0 16 * * *' }]);
    expect(desktopJob.defaults.run.shell).toBe('bash');
  });

  it('gates publication on parallel checks of the same release commit', () => {
    expect(desktopJob.needs).toBe('prepare');
    expect(desktopJob.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(desktopJob.strategy.matrix.os).toEqual([
      'ubuntu-22.04',
      'windows-2022',
    ]);
    expect(desktopJob['continue-on-error']).toBeUndefined();
    // The shell lane runs in parallel with build; publish joins on both, so
    // a failed shell check blocks publication without serializing ahead of
    // the 120-minute build that runs the same tests on every matrix entry.
    // シェルのレーン（desktop_shell）は build と並列に走り、publish は両方を待ち合わせる。そのため
    // シェルのチェックが失敗すれば公開は止まり、しかも、すべてのマトリクス項目で同じテストを実行する
    // 120 分のビルドの前に直列に並ぶこともない。
    // 【補足】さらに 3 ジョブとも prepare が決めた同一コミット（qwen_code_sha）をチェックアウトすることを確認する。
    expect(release.jobs.build.needs).toBe('prepare');
    expect(release.jobs.publish.needs).toEqual([
      'prepare',
      'desktop_shell',
      'build',
    ]);
    for (const name of ['desktop_shell', 'build', 'publish']) {
      const checkout = release.jobs[name].steps.find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(checkout.with.ref).toBe(
        '${{ needs.prepare.outputs.qwen_code_sha }}',
      );
    }
    expect(release.jobs.build.env.QWEN_CODE_COMMIT).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );
  });

  // 【補足】クレートがあれば常に changed=true となり、Linux ではリリーステストが実行されること。
  it('runs release tests whenever the desktop crate is present', () => {
    expect(filterRun).toMatch(/^changed=true$/mu);
    const lane = stepNamed('Run desktop release tests');
    expect(lane.run).toBe('node scripts/test-release.js');
    expect(lane.if).toBe(
      "${{ steps.filter.outputs.changed == 'true' && runner.os == 'Linux' }}",
    );
  });
});

#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveLogRoot, sliceNewLog } from './resolve-log-root.js';
import {
  verifyBundledRipgrep,
  verifyRuntimeIntegrity,
} from './runtime-smoke-checks.js';
import {
  findLinuxInstallers,
  findRuntimeRoot,
  parseInstallerArgs,
  verifyAppImageClosure,
  verifyRpmDependencies,
  verifyExtractedRuntime,
} from './smoke-linux-installers.js';

// 【補足】このファイルの役割: デスクトップアプリ（packages/desktop）のリリース関連の設定・スクリプトを
// まとめて検証する自前のテストランナー（vitest ではなく node:assert を直接使う）。
// `npm run test:release`（package.json の test:release）や `node scripts/test-release.js` で実行され、
// .github/workflows/desktop-release.yml の CI ジョブからも呼ばれる。
// 検証対象は主に次の 4 種類:
// 1. ファイル内容の静的検査: .github/workflows/desktop-release.yml、tauri.conf.json、capabilities/*.json、
//    Rust ソース（main.rs / runtime.rs）、NSIS インストーラーフックなどを正規表現で読み、
//    セキュリティや互換性に必要な記述が消えていないかを確認する（回帰防止の「ゲート」）。
// 2. JS の実行検査: bootstrap/bootstrap.js や main.rs 内の ZOOM_HOTKEY_SCRIPT を node:vm のサンドボックスで実行し、
//    DOM / Tauri API の偽物（ハーネス）に対する振る舞いを確認する。
// 3. 補助スクリプトの単体検査: resolve-log-root.js、smoke-linux-installers.js、runtime-smoke-checks.js、
//    prepare-runtime.js、version.js、更新マニフェスト生成スクリプトを一時ディレクトリ上で実行する。
// 4. 上の各 test* 関数は下のトップレベル try ブロックで順に呼ばれ、最初の assert 失敗で例外終了する。
// 作業用の一時ディレクトリ（root）は finally で必ず削除する。

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const repoRoot = path.resolve(packageDir, '../..');
const manifestScript = path.join(
  repoRoot,
  '.github',
  'scripts',
  'create-desktop-update-manifest.mjs',
);
const electronBridgeScript = path.join(
  repoRoot,
  '.github',
  'scripts',
  'create-electron-bridge-manifest.mjs',
);
const versionScript = path.join(packageDir, 'scripts', 'version.js');
const tauriConfig = JSON.parse(
  fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
    'utf8',
  ),
);

// 【補足】ESM のトップレベル await（下の await testBootstrapWorkspaceVisibility()）が使えるので、
// 非同期テストもそのまま順番に待てる。canSpawnShebang は「#! 付きスクリプトを直接実行できる環境か」で、
// 実行できない環境（noexec の一時領域など）では実行系のテストを一部スキップするために各テストへ渡す。
const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'qwen-desktop-release-test-'),
);
try {
  const canSpawnShebang = probeShebangExecution(path.join(root, 'exec-probe'));
  testBootstrapBridgeConfiguration();
  testZoomHotkeyScript();
  await testBootstrapWorkspaceVisibility();
  testLegacyApplicationIdentity();
  testWindowsInstallerStopsBundledRuntime();
  testElectronBridgeWorkflow();
  testReleaseMatrixCoversUpdaterPlatforms();
  testLinuxReleaseLegsHaveGlibcContracts();
  testDesktopReleaseSigningWorkflow();
  testDesktopReleaseHardening();
  testImmutableRuntimePatchelf(path.join(root, 'patchelf'), canSpawnShebang);
  testLinuxInstallerSmokeDiscovery(path.join(root, 'linux-installers'));
  testLinuxInstallerSmokeArguments();
  testRpmDependencyVerification();
  testAppImageDependencyClosure(
    path.join(root, 'appimage-closure'),
    canSpawnShebang,
  );
  testRuntimeSmokeChecks(path.join(root, 'runtime-smoke'), canSpawnShebang);
  testRuntimeTargetMappings();
  testUpdaterMirrorConfiguration();
  testResolveLogRoot();
  testSliceNewLog();
  testUpdateManifest(path.join(root, 'manifest'));
  testElectronBridgeManifest(path.join(root, 'electron-bridge'));
  testVersionSynchronization(path.join(root, 'version'));
  testRuntimePreparation(path.join(root, 'runtime'));
  console.log('Desktop release helper checks passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// 【補足】`#!/usr/bin/env sh` 付きの小さなスクリプトを書いて実行し、終了コード 0 なら true を返す。
function probeShebangExecution(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/usr/bin/env sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  const result = spawnSync(file, [], { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

// 【補足】起動画面（bootstrap/index.html と bootstrap.js）の検証:
// - ロゴ画像が同梱され、reduced-motion（視差効果を減らす OS 設定）時も中央揃えのスタイルが残っていること
// - runtime.rs がコンソール窓を出さないヘルパー（spawn_runtime_group）でデーモンを起動していること
// - 起動中はワークスペース表示を隠し、失敗時は表示すること。再試行後に遅れて届いた古い bootstrap_state の
//   結果が新しい状態を上書きしないこと。選択ダイアログをキャンセルしたら idle に戻り表示を保つこと
// createBootstrapHarness で bootstrap.js を偽の DOM / Tauri API 上で実行して確認する。
async function testBootstrapWorkspaceVisibility() {
  const bootstrapHtml = fs.readFileSync(
    path.join(packageDir, 'bootstrap', 'index.html'),
    'utf8',
  );
  assert.match(bootstrapHtml, /class="mark" src="qwen-code-logo\.svg"/);
  assert.ok(
    fs.existsSync(path.join(packageDir, 'bootstrap', 'qwen-code-logo.svg')),
    'The bootstrap splash mark must ship with the frontendDist directory.',
  );
  assert.doesNotMatch(bootstrapHtml, /class="mark">Q</);
  const reducedMotionBlock = bootstrapHtml.match(
    /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)(?:@media|<\/style>)/,
  );
  assert.ok(
    reducedMotionBlock,
    'The bootstrap splash must keep a reduced-motion media block.',
  );
  for (const centeringRule of [
    /body\[data-state='starting'\] \.brand \{[^}]*justify-content: center;[^}]*\}/,
    /body\[data-state='starting'\] \.status \{[^}]*text-align: center;[^}]*\}/,
  ]) {
    assert.match(
      reducedMotionBlock[1],
      centeringRule,
      'The reduced-motion startup view must keep the logo and status text on the same horizontal center.',
    );
  }
  const runtimeSource = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'runtime.rs'),
    'utf8',
  );
  assert.match(
    runtimeSource,
    /let mut child = spawn_runtime_group\(&mut command\)/,
    'DesktopRuntime::start must spawn the runtime through the hidden-console helper.',
  );
  const primary = await createBootstrapHarness();
  const { body, commands, element, listeners, resolveBootstrapState } = primary;

  listeners['runtime-starting']({
    payload: '/Users/example/Projects/qwen-code',
  });
  assert.equal(body.dataset.state, 'starting');
  assert.equal(element('#workspace').hidden, true);

  listeners['runtime-failed']({ payload: 'runtime failed' });
  assert.equal(body.dataset.state, 'error');
  assert.equal(element('#workspace').hidden, false);
  assert.equal(
    element('#workspace').textContent,
    '/Users/example/Projects/qwen-code',
  );
  await element('#logs').listeners.click();
  assert.equal(element('#workspace').hidden, false);

  element('#retry').listeners.click();
  assert.equal(commands.at(-1), 'restart_runtime');
  assert.equal(body.dataset.state, 'starting');
  assert.equal(element('#workspace').hidden, true);

  resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'starting',
    workspace: '/Users/example/Documents',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element('#title').textContent, 'Restarting Qwen Code');
  assert.equal(
    element('#workspace').hidden,
    true,
    'A stale bootstrap snapshot must not overwrite a newer recovery action.',
  );

  const failed = await createBootstrapHarness();
  failed.listeners['runtime-failed']({ payload: 'runtime failed' });
  failed.resolveBootstrapState({
    desktopVersion: '0.2.0',
    status: 'idle',
    workspace: '/Users/example/Documents/Qwen',
    error: 'runtime failed',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed.element('#workspace').hidden, false);
  assert.equal(
    failed.element('#workspace').textContent,
    '/Users/example/Documents/Qwen',
  );

  const cancelled = await createBootstrapHarness();
  cancelled.listeners['runtime-starting']({
    payload: '/Users/example/Documents/Qwen',
  });
  cancelled.listeners['runtime-failed']({ payload: 'runtime failed' });
  await cancelled.element('#choose').listeners.click();
  assert.equal(cancelled.body.dataset.state, 'idle');
  assert.equal(cancelled.element('#workspace').hidden, false);
  assert.equal(
    cancelled.element('#workspace').textContent,
    '/Users/example/Documents/Qwen',
  );
}

// 【補足】bootstrap.js を実行するためのテスト用ハーネス（偽物の実行環境）。
// - element(selector): querySelector の代わりに、addEventListener を記録するだけの偽要素を返す
// - tauri.core.invoke: 呼ばれたコマンド名を commands に記録し、bootstrap_state は外から解決できる Promise を返す
//   （resolveBootstrapState で好きなタイミングに応答させ、応答の遅延を再現する）。restart_runtime は永遠に解決しない
// - tauri.event.listen: 登録されたリスナーを listeners に保存し、テストからイベントを直接発火できるようにする
// vm.runInNewContext で document / window だけを与えた隔離コンテキストでスクリプトを実行する。
async function createBootstrapHarness() {
  const elements = {};
  const element = (selector) => {
    elements[selector] ??= {
      addEventListener(event, listener) {
        this.listeners ??= {};
        this.listeners[event] = listener;
      },
      style: {},
    };
    return elements[selector];
  };
  const listeners = {};
  const commands = [];
  const body = { dataset: {} };
  let resolveBootstrapState;
  const tauri = {
    core: {
      invoke: async (command) => {
        commands.push(command);
        if (command === 'bootstrap_state') {
          return new Promise((resolve) => {
            resolveBootstrapState = resolve;
          });
        }
        if (command === 'open_logs') throw new Error('no file handler');
        if (command === 'choose_workspace') return null;
        if (command === 'restart_runtime') return new Promise(() => {});
        throw new Error(`Unexpected desktop command: ${command}`);
      },
    },
    event: {
      listen: async (event, listener) => {
        listeners[event] = listener;
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(packageDir, 'bootstrap', 'bootstrap.js'), 'utf8'),
    {
      document: { body, querySelector: element },
      window: { __TAURI__: tauri },
    },
    { timeout: 5000 },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return {
    body,
    commands,
    element,
    listeners,
    resolveBootstrapState: (state) => resolveBootstrapState(state),
  };
}

// 【補足】旧 Electron 版からの移行に必要な識別情報を検証する。製品名・アプリ識別子が Electron 版と同じであること、
// Windows の NSIS インストーラーフック（electron-migration.nsh）が旧版のレジストリキーを見つけ、
// 旧版のアンインストーラーをサイレント実行し、失敗したら中断（Abort）すること。
function testLegacyApplicationIdentity() {
  const config = JSON.parse(
    fs.readFileSync(
      path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
      'utf8',
    ),
  );
  assert.equal(config.productName, 'Qwen Code Desktop');
  assert.equal(config.identifier, 'com.alibaba.qwen-code');
  assert.equal(
    config.bundle.windows.nsis.installerHooks,
    'windows/electron-migration.nsh',
  );
  const migrationHook = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'windows', 'electron-migration.nsh'),
    'utf8',
  );
  assert.match(migrationHook, /Software\\821b18a9-7c63-5bb4-9e20-51ba63d5ecc3/);
  assert.match(migrationHook, /!macro NSIS_HOOK_PREINSTALL/);
  assert.match(
    migrationHook,
    /StrCpy \$R1 \$R1 17\s*\n\s*\$\{If\} \$R0 != ""\s*\n\s*\$\{AndIf\} \$R1 == "Qwen Code Desktop"/,
  );
  assert.match(
    migrationHook,
    /\$\{AndIf\} \$\{FileExists\} "\$R0\\Uninstall Qwen Code Desktop\.exe"/,
  );
  assert.match(
    migrationHook,
    /ExecWait '"\$R0\\Uninstall Qwen Code Desktop\.exe" \/currentuser \/S --updated _\?=\$R0'/,
  );
  assert.match(migrationHook, /\$\{If\} \$R2 != 0\s*\n\s*Abort/);
}

// 【補足】Windows インストーラーが、ファイルのコピー前に同梱ランタイム（runtime\qwen-code\node\node.exe）の
// プロセスを停止することを検証する。実行中の node.exe がロックしていると上書きできず更新が失敗するため。
// macroBody は .nsh から指定マクロ（!macro 名 ... !macroend）の本文を取り出すヘルパー。
function testWindowsInstallerStopsBundledRuntime() {
  const hook = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'windows', 'electron-migration.nsh'),
    'utf8',
  );
  const macroBody = (name) => {
    const match = hook.match(
      new RegExp(`!macro ${name}\\s([\\s\\S]*?)!macroend`),
    );
    assert.ok(match, `${name} must define the installer step`);
    return match[1];
  };
  // An update driven by a build that predates the app-side runtime stop can
  // only be unlocked by the installer, and the pre-install stage is the only
  // hook that runs before the copy stage (#15933).
  //
  // 日本語
  // アプリ側でランタイムを停止する処理が入る前のビルドから更新する場合、ロックを外せるのはインストーラーだけで、
  // コピー段階より前に実行されるフックは pre-install（NSIS_HOOK_PREINSTALL）しかない（#15933）。
  assert.match(
    macroBody('NSIS_HOOK_PREINSTALL'),
    /!insertmacro StopBundledRuntime/,
  );
  assert.ok(
    hook.indexOf('!macro StopBundledRuntime') <
      hook.indexOf('!insertmacro StopBundledRuntime'),
    'StopBundledRuntime must be defined before the hook inserts it',
  );
  const stop = macroBody('StopBundledRuntime');
  assert.match(
    stop,
    /StrCpy \$R0 "\$INSTDIR\\runtime\\qwen-code\\node\\node\.exe"/,
  );
  // Matching the image path, not the process name, is what keeps a node.exe
  // the user runs elsewhere alive; a name-only kill has to redden the gate.
  // プロセス名ではなく実行ファイルのパスで照合することで、ユーザーが別の場所で動かしている node.exe を
  // 巻き込まずに済む。名前だけで kill する実装（taskkill など）になったら、このゲートで失敗させる。
  assert.match(stop, /Get-CimInstance Win32_Process/);
  assert.match(
    stop,
    /\$\$_\.ExecutablePath\.StartsWith\(\$\$root,\[StringComparison\]::OrdinalIgnoreCase\)/,
  );
  assert.match(stop, /Stop-Process -Id \$\$_\.ProcessId -Force/);
  assert.doesNotMatch(stop, /KillProcess|taskkill/i);
  // Killing is not unlocking: the step has to wait for the image to become
  // writable instead of running into the copy while a handle lingers.
  // プロセスを止めてもすぐにロックが外れるとは限らない。ハンドルが残ったままコピーに進まず、
  // 実行ファイルが書き込み可能になるまで待つ必要がある。
  assert.match(
    stop,
    /\[IO\.File\]::Open\(\$\$exe,\[IO\.FileMode\]::Open,\[IO\.FileAccess\]::Write,/,
  );
  assert.match(stop, /if\(\$\$locked\)\{exit 1\}/);
  // Only an explicit zero continues. A lock that survives the wait, or
  // nsExec failing to run PowerShell, must abort before the copy rather than
  // falling through to the Ignore dialog. The message gives the user an
  // actionable recovery path; a silent install must not show a dialog.
  //
  // 日本語
  // 明示的に 0 が返ったときだけ続行する。待っても残るロックや、nsExec が PowerShell を実行できなかった場合は、
  // 「無視」ダイアログに進まずコピー前に中断しなければならない。中断メッセージにはユーザーが取れる対処法を示し、
  // サイレントインストールではダイアログを出さない。
  assert.match(
    stop,
    /\$\{If\} \$R1 != "0"\s*\n\s*\$\{If\} \$\{Silent\}\s*\n\s*Abort\s*\n\s*\$\{Else\}\s*\n\s*Abort "/,
  );
}

// 【補足】旧 Electron 版の自動更新（electron-updater）利用者を Tauri 版へ移行させる「ブリッジ」リリースの
// ワークフロー設定を検証する。latest-mac.yml / latest.yml / latest-linux.yml を生成・公開すること、
// ブリッジ版が新しい安定版のフィードを上書きしようとしたらエラーにすること、macOS の zip/dmg 成果物名など。
function testElectronBridgeWorkflow() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  assert.match(workflow, /^ {6}electron_bridge:$/m);
  assert.match(workflow, /create-electron-bridge-manifest\.mjs/);
  assert.match(workflow, /macos:latest-mac\.yml/);
  assert.match(workflow, /windows:latest\.yml/);
  assert.match(workflow, /linux:latest-linux\.yml/);
  assert.match(
    workflow,
    /windows_installers=\(release-assets\/\*-setup\.exe\)/,
  );
  assert.match(
    workflow,
    /linux_appimages=\(release-assets\/\*_amd64\.AppImage\)/,
  );
  assert.match(workflow, /^\s+release-assets\/latest\.yml$/m);
  assert.match(workflow, /^\s+release-assets\/latest-linux\.yml$/m);
  assert.match(workflow, /^\s+"\$\{windows_installers\[0\]\}"$/m);
  assert.match(workflow, /^\s+"\$\{linux_appimages\[0\]\}"$/m);
  assert.match(
    workflow,
    /if \[ "\$ELECTRON_BRIDGE" = 'true' \]; then\s+echo "::error::Electron bridge \$RELEASE_VERSION cannot replace newer stable feed \$current\."\s+exit 1/,
  );
  for (const artifact of [
    'Qwen-Code-Desktop-arm64.zip',
    'Qwen-Code-Desktop-x64.zip',
    'Qwen-Code-Desktop-arm64.dmg',
    'Qwen-Code-Desktop-x64.dmg',
  ]) {
    assert.match(workflow, new RegExp(artifact.replaceAll('.', '\\.')));
  }
}

// 【補足】リリースワークフローのビルドマトリクス（rust_target の一覧）と、更新マニフェスト生成スクリプト
// （.github/scripts/create-desktop-update-manifest.mjs）が公開するプラットフォーム一覧が 1 対 1 に一致することを検証する。
function testReleaseMatrixCoversUpdaterPlatforms() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const manifestSource = fs.readFileSync(manifestScript, 'utf8');
  // The matrix speaks in rust targets and the updater feed in Tauri's
  // `${os}-${arch}` keys, so this table is the only thing tying them together.
  // A leg nobody taught the manifest about still ships its artifact while the
  // feed omits it, and nothing downstream fails loudly: that is how an arm64
  // Linux installer ends up pulling the x86_64 AppImage (#12806).
  //
  // 日本語
  // マトリクスは Rust のターゲット名で、更新フィードは Tauri の `${os}-${arch}` キーで書かれており、
  // 両者を結び付けているのはこの対応表だけである。マニフェストに登録されていないビルドは成果物だけ出荷され
  // フィードから漏れるが、下流で目立つ失敗は起きない。arm64 Linux のインストーラーが x86_64 の AppImage を
  // 取得してしまった不具合（#12806）はこうして起きた。
  const updaterPlatformByRustTarget = {
    'aarch64-apple-darwin': 'darwin-aarch64',
    'x86_64-apple-darwin': 'darwin-x86_64',
    'x86_64-pc-windows-msvc': 'windows-x86_64',
    'x86_64-unknown-linux-gnu': 'linux-x86_64',
    'aarch64-unknown-linux-gnu': 'linux-aarch64',
  };
  const built = new Set();
  for (const [, target] of workflow.matchAll(
    /^ +rust_target: '([^']+)'\s*$/gm,
  )) {
    const platform = updaterPlatformByRustTarget[target];
    assert.ok(
      platform,
      `build matrix target ${target} has no updater platform mapping`,
    );
    built.add(platform);
  }
  assert.ok(built.size > 0, 'the build matrix must declare rust targets');
  // Keyed on the `[platform, selectArtifact(` entry shape, so commenting out
  // one of the multi-line entries stops it counting as published.
  // `[platform, selectArtifact(` という要素の形で数えるので、複数行にわたるエントリの 1 つを
  // コメントアウトすれば公開対象として数えられなくなる。
  const published = new Set();
  for (const [, platform] of manifestSource.matchAll(
    /\[\s*'((?:darwin|linux|windows)-(?:x86_64|aarch64))'\s*,/g,
  )) {
    published.add(platform);
  }
  assert.deepEqual(
    [...built].sort(),
    [...published].sort(),
    'every build matrix leg needs an updater feed entry, and every feed entry ' +
      'needs a leg that produces it',
  );
}

// 【補足】Linux 向けビルド（マトリクスの各 leg）が glibc の下限（glibc_floor）を宣言し、それを守る環境で
// ビルドされることを検証する。古い glibc のディストリビューションでも動くよう、rpm を作らない leg は
// ubuntu-22.04（glibc 2.35）固定、rpm を作る leg はダイジェスト固定（@sha256:...）のコンテナで作る。
// 各 leg の YAML を正規表現で取り出して { name, os, container, ... } の配列にしてから確認する。
function testLinuxReleaseLegsHaveGlibcContracts() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const linuxImageFloor = 'ubuntu-22.04';
  assert.match(
    workflow,
    /^ {4}runs-on: '\$\{\{ matrix\.os \}\}'$/m,
    'the build job must run on the matrix `os:` image',
  );
  assert.match(
    workflow,
    /^ {4}container: \$\{\{ matrix\.container \|\| null \}\}[ ]# yamllint disable-line rule:quoted-strings$/m,
    'the build job must only add a container when the matrix leg names one',
  );
  const legs = [];
  for (const [, name, body] of workflow.matchAll(
    /^ {10}- name: '([^']+)'[ \t]*\n((?: {12}\w+: '[^']*'[ \t]*\n)+)/gm,
  )) {
    const field = (key) =>
      body.match(new RegExp(`^ {12}${key}: '([^']*)'[ \\t]*$`, 'm'))?.[1];
    legs.push({
      name,
      os: field('os'),
      container: field('container'),
      artifactSuffix: field('artifact_suffix'),
      glibcFloor: field('glibc_floor'),
      rpm: field('rpm'),
      epel: field('epel'),
      rustTarget: field('rust_target'),
    });
  }
  // The parity check above keys on `rust_target:` lines alone; this walk keys
  // on whole matrix entries, so a shape drift that hides an `os:` from the
  // entry regex has to surface as a count mismatch rather than as silence.
  // 上の対応チェックは `rust_target:` 行だけを見るが、ここではマトリクスのエントリ全体を見る。
  // 書式の変化でエントリ用の正規表現から `os:` が見えなくなった場合に、黙って見逃さず件数の不一致として表面化させる。
  const targetLines = workflow.match(/^ +rust_target: '[^']+'\s*$/gm) ?? [];
  assert.equal(
    legs.length,
    targetLines.length,
    'every build matrix entry must be readable as a `- name:` block with its ' +
      'own `os:` and `rust_target:` fields',
  );
  for (const leg of legs) {
    assert.ok(
      leg.os && leg.rustTarget,
      `build matrix entry ${leg.name} must carry both \`os:\` and ` +
        '`rust_target:` as adjacent quoted fields',
    );
  }
  const linuxLegs = legs.filter((leg) =>
    leg.rustTarget?.endsWith('-unknown-linux-gnu'),
  );
  assert.ok(
    linuxLegs.length >= 2,
    'the build matrix must declare both Linux legs',
  );
  for (const leg of linuxLegs) {
    assert.ok(leg.artifactSuffix, `${leg.name} must declare artifact_suffix`);
    assert.match(
      leg.glibcFloor,
      /^\d+\.\d+$/,
      `${leg.name} must declare its glibc floor`,
    );
    assert.ok(
      leg.rpm === 'true' || leg.rpm === 'false',
      `${leg.name} must declare whether it builds rpm`,
    );
    assert.ok(
      leg.epel === 'true' || leg.epel === 'false',
      `${leg.name} must declare whether it enables EPEL`,
    );
    if (leg.rpm === 'true') {
      assert.match(
        leg.container,
        /^(?:docker\.io|quay\.io)\/[^@]+@sha256:[0-9a-f]{64}$/,
        `${leg.name} must use a digest-pinned container`,
      );
      assert.doesNotMatch(
        leg.container,
        /^docker:\/\//,
        `${leg.name} must not use a docker:// container ref`,
      );
      assert.equal(
        leg.epel,
        leg.artifactSuffix.endsWith('rhel10') ? 'true' : 'false',
        `${leg.name} must declare EPEL for the target root`,
      );
    } else {
      assert.equal(leg.container, '', `${leg.name} must not use a container`);
      assert.equal(leg.epel, 'false', `${leg.name} must not enable EPEL`);
      assert.ok(
        leg.os === linuxImageFloor || leg.os === `${linuxImageFloor}-arm`,
        `${leg.name} (${leg.rustTarget}) builds on '${leg.os}', but the Linux ` +
          `artifacts must link against the glibc of ${linuxImageFloor}; raise ` +
          'the floor for both Linux legs together, or keep this leg on the ' +
          'pinned image',
      );
      assert.equal(leg.glibcFloor, '2.35');
    }
  }
}

// 【補足】リリースワークフローのコード署名設定を検証する。証明書とパスワードの片方だけ設定されている
// 不完全な状態では失敗させる（fail closed）こと、署名設定がある場合に未署名のインストーラーを許さないことなど。
function testDesktopReleaseSigningWorkflow() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  const primaryIncomplete =
    '$primaryIncomplete = ([bool]$env:WINDOWS_CERTIFICATE) -ne ' +
    '([bool]$env:WINDOWS_CERTIFICATE_PASSWORD)';
  const legacyIncomplete =
    '$legacyIncomplete = ([bool]$env:LEGACY_WIN_CSC_LINK) -ne ' +
    '([bool]$env:LEGACY_WIN_CSC_KEY_PASSWORD)';
  assert.ok(
    workflow.includes(primaryIncomplete),
    'Windows signing must fail closed when the primary certificate pair is incomplete',
  );
  assert.ok(
    workflow.includes(legacyIncomplete),
    'Windows signing must fail closed when the legacy certificate pair is incomplete',
  );
  assert.ok(
    workflow.includes(
      'elif [ "$RUNNER_OS" = \'Windows\' ] && [ -n "$WINDOWS_CONFIG" ]; then',
    ),
    'Windows builds must only pass a Tauri config when signing config exists',
  );
  assert.ok(
    workflow.includes(
      "$signature.Status -eq 'NotSigned' -and -not $env:WINDOWS_CONFIG",
    ),
    'Unsigned Windows installers are only allowed when no signing config exists',
  );
  // The step used to name the binaries it signed. It now discovers them,
  // because the runtime is a copy of the CLI's dist tree and gains native
  // payload without this package changing — an unsigned renderer library
  // reached the notary service that way. These assertions pin the discovery
  // and the properties the old list guaranteed by construction.
  //
  // 日本語
  // 以前このステップは署名するバイナリを名前で列挙していたが、今は自動で探索する。ランタイムは CLI の dist
  // ツリーのコピーで、このパッケージを変えなくてもネイティブバイナリが増えうるためで、実際に未署名の
  // レンダラーライブラリが公証（notarization）サービスに届いてしまった。以下のアサーションは、探索処理と、
  // 旧リストなら構造上保証されていた性質（Node.js だけに entitlements を付ける等）を固定する。
  assert.match(
    workflow,
    /if \[ "\$\(file -b --mime-type "\$file"\)" = 'application\/x-mach-binary' \]; then/,
    'the vendor signing step must discover Mach-O binaries rather than list them',
  );
  assert.match(
    workflow,
    /done < <\(find "\$runtime_dir" -type f -print0\)/,
    'Mach-O discovery must cover the whole staged runtime',
  );
  assert.ok(
    workflow.includes(
      '--entitlements src-tauri/NodeEntitlements.plist "$file"',
    ),
    'Node.js must use its minimal helper entitlements',
  );
  const entitlementFlags = workflow
    .slice(
      workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'"),
      workflow.indexOf(
        "name: 'Refresh bundled runtime checksums after signing",
      ),
    )
    .match(/--entitlements/g);
  assert.deepStrictEqual(
    entitlementFlags,
    ['--entitlements'],
    'only the Node.js branch may pass entitlements; everything else signs without them',
  );
  assert.match(
    workflow,
    /codesign --verify --strict "\$file"/,
    'the signing step must verify what it signed instead of leaving it to the notary service',
  );
  const nodeEntitlements = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'NodeEntitlements.plist'),
    'utf8',
  );
  const appEntitlements = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'Entitlements.plist'),
    'utf8',
  );
  assert.match(
    appEntitlements,
    /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/,
    'the app bundle must keep microphone access for voice dictation',
  );
  const infoPlist = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'Info.plist'),
    'utf8',
  );
  assert.match(
    infoPlist,
    /NSMicrophoneUsageDescription<\/key>\s*<string>.+<\/string>/,
    'the app bundle must declare a non-empty microphone usage description',
  );
  assert.match(
    nodeEntitlements,
    /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/,
    'the bundled Node.js runtime must keep its JIT entitlement',
  );
  assert.doesNotMatch(
    nodeEntitlements,
    /com\.apple\.security\.device\.audio-input/,
    'Node.js must not receive microphone access',
  );
  assert.match(
    workflow,
    /No Mach-O binary found under \$runtime_dir/,
    'a runtime with no native binary must fail rather than silently sign nothing',
  );
  assert.match(
    workflow,
    /Node\.js runtime binary not found at \$node_bin/,
    'missing Node.js runtime binary must be visible in release logs',
  );
  assert.match(
    workflow,
    /Print :com\.apple\.security\.device\.audio-input/,
    'the macOS signature check must keep verifying the audio-input entitlement',
  );
  assert.match(
    workflow,
    /Print :NSMicrophoneUsageDescription/,
    'the packaged smoke must keep verifying the microphone usage description',
  );
  assert.ok(
    workflow.indexOf("name: 'Prepare bundled runtime'") <
      workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'"),
    'vendor binaries must be signed after the runtime is prepared',
  );
  assert.ok(
    workflow.indexOf("name: 'Sign bundled vendor binaries (macOS)'") <
      workflow.indexOf("name: 'Build desktop installers'"),
    'vendor binaries must be signed before Tauri builds installers',
  );
}

// 【補足】リリースワークフローの堅牢化（hardening）設定を検証する。プレリリースが安定版の版番号を使わないこと、
// 収集する成果物を拡張子の許可リストで絞ること、Node.js アーカイブのキャッシュ、ランタイムのチェックサム作成後の置換、
// Linux ビルドで patchelf がチェックサム済みランタイムを書き換えないためのラッパー、各ステップの実行順序など。
function testDesktopReleaseHardening() {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'desktop-release.yml'),
    'utf8',
  );
  assert.match(
    workflow,
    /IS_PRERELEASE" = 'true' \] && \[\[ ! "\$version" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+-/,
    'prerelease builds must not reuse a stable Desktop version',
  );
  assert.match(
    workflow,
    /\*-setup\.exe\|\*-setup\.exe\.sig/,
    'Windows release collection must allow only installer executables',
  );
  assert.doesNotMatch(
    workflow.slice(
      workflow.indexOf('elif [ "$RUNNER_OS" = \'Windows\' ]'),
      workflow.indexOf('elif [ "$RUNNER_OS" = \'Linux\' ]'),
    ),
    /\*\.exe\)/,
    'Windows release collection must not include embedded executables',
  );
  assert.match(
    workflow,
    /\*\.AppImage\|\*\.AppImage\.sig\|\*\.deb\|\*\.deb\.sig/,
    'Linux release collection must keep allowing AppImage, deb, and signatures',
  );
  assert.match(
    workflow,
    /\*\.rpm\) name="\$\{name%\.rpm\}-\$\{\{ matrix\.artifact_suffix \}\}\.rpm"/,
    'rpm artifacts must carry a unique root suffix',
  );

  const prepareRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    'utf8',
  );
  assert.match(
    prepareRuntime,
    /QWEN_DESKTOP_NODE_CACHE_DIR/,
    'runtime preparation must cache verified Node.js archives',
  );
  assert.match(
    workflow,
    /desktop-node-v2-\$\{\{ matrix\.artifact_suffix \}\}-\$\{\{ env\.NODE_VERSION \}\}-\$\{\{ inputs\.dry_run \}\}/,
    'release builds must persist the bundled Node.js archive cache',
  );
  assert.match(workflow, /actions\/cache\/restore@/);
  assert.match(workflow, /actions\/cache\/save@/);
  assert.equal(
    (
      workflow.match(
        /path: '\$\{\{ steps\.node-cache-path\.outputs\.path \}\}'/g,
      ) ?? []
    ).length,
    2,
    'cache restore and save must share the configured cache path',
  );
  assert.ok(
    prepareRuntime.indexOf('replaceRuntime();') >
      prepareRuntime.indexOf('writeChecksums();'),
    'runtime replacement must happen only after assembly and checksums finish',
  );
  assert.match(
    workflow,
    /^ {12}PATCHELF="\$GITHUB_WORKSPACE\/packages\/desktop\/scripts\/patchelf-immutable-runtime\.sh"$/m,
    'Linux installer builds must protect the checksummed runtime from post-link rewrites',
  );
  assert.match(
    workflow,
    /^ {12}QWEN_DESKTOP_PATCHELF="\$\(command -v patchelf \|\| true\)"$/m,
    'the rpm path must tolerate a root without patchelf',
  );
  assert.match(
    workflow,
    /^ {12}export QWEN_DESKTOP_PATCHELF PATCHELF$/m,
    'both patchelf variables must be exported to the Tauri build',
  );
  const smokeRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'smoke-runtime.js'),
    'utf8',
  );
  const integrityCheck = smokeRuntime.indexOf(
    'const manifest = verifyRuntimeIntegrity(runtimeRoot);',
  );
  const ripgrepCheck = smokeRuntime.indexOf(
    'verifyBundledRipgrep(runtimeRoot, manifest.target);',
  );
  assert.ok(
    integrityCheck !== -1 && integrityCheck < ripgrepCheck,
    'the pre-bundle gate must probe ripgrep after verifying the runtime',
  );
  const buildIndex = workflow.indexOf("name: 'Build desktop installers'");
  const installerSmokeIndex = workflow.indexOf(
    "name: 'Verify Linux installer runtimes'",
  );
  const collectIndex = workflow.indexOf("name: 'Collect artifacts'");
  assert.ok(
    buildIndex < installerSmokeIndex && installerSmokeIndex < collectIndex,
    'final Linux installer runtimes must be verified before artifacts are collected',
  );
}

// 【補足】scripts/patchelf-immutable-runtime.sh（patchelf のラッパー）を偽の patchelf で実行して検証する。
// Tauri の AppImage ビルドは同梱 ELF に patchelf をかけるが、チェックサム済みランタイム配下の ELF を書き換えると
// 整合性検査が壊れるため、ラッパーはランタイム配下（*/runtime/qwen-code/*）への --set-rpath だけを
// スキップし、それ以外（読み取り専用の --print-rpath やアプリ本体への書き換え）は本物の patchelf に委譲する。
// 偽 patchelf は受け取った引数を QWEN_TEST_PATCHELF_LOG に記録し、終了コードを環境変数で制御できる。
// 検証: スキップ時は偽 patchelf が呼ばれない / 委譲時は引数がそのまま渡る / 終了コードが伝播する /
// 対象ファイルが無ければ失敗する。
function testImmutableRuntimePatchelf(directory, canSpawnShebang) {
  if (!canSpawnShebang) {
    console.log('SKIP patchelf wrapper: shebang execution unavailable');
    return;
  }
  const wrapper = path.join(
    packageDir,
    'scripts',
    'patchelf-immutable-runtime.sh',
  );
  const fakePatchelf = path.join(directory, 'patchelf');
  const log = path.join(directory, 'patchelf.log');
  const runtimeElf = path.join(
    directory,
    'AppDir',
    'usr',
    'lib',
    'Qwen Code Desktop',
    'runtime',
    'qwen-code',
    'lib',
    'vendor',
    'ripgrep',
    'x64-linux',
    'rg',
  );
  const appElf = path.join(directory, 'AppDir', 'usr', 'bin', 'desktop');
  fs.mkdirSync(path.dirname(runtimeElf), { recursive: true });
  fs.mkdirSync(path.dirname(appElf), { recursive: true });
  fs.writeFileSync(runtimeElf, 'runtime');
  fs.writeFileSync(appElf, 'app');
  fs.writeFileSync(log, '');
  fs.writeFileSync(
    fakePatchelf,
    [
      '#!/usr/bin/env sh',
      '{',
      '  printf \'argc=%s\' "$#"',
      '  for arg in "$@"; do printf \'[%s]\' "$arg"; done',
      "  printf '\\n'",
      '} >> "$QWEN_TEST_PATCHELF_LOG"',
      'printf \'%s\\n\' "$QWEN_TEST_PATCHELF_STDOUT"',
      'exit "${QWEN_TEST_PATCHELF_STATUS:-0}"',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakePatchelf, 0o755);
  const env = {
    ...process.env,
    QWEN_DESKTOP_PATCHELF: fakePatchelf,
    QWEN_TEST_PATCHELF_LOG: log,
    QWEN_TEST_PATCHELF_STDOUT: '$ORIGIN/../lib',
  };

  const skipped = spawnSync(wrapper, ['--set-rpath', '$ORIGIN', runtimeElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(
    skipped.stderr,
    `patchelf-immutable-runtime: skipped --set-rpath on ${runtimeElf}\n`,
  );
  assert.equal(fs.readFileSync(log, 'utf8'), '');

  const readOnly = spawnSync(wrapper, ['--print-rpath', runtimeElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.equal(readOnly.stdout, '$ORIGIN/../lib\n');
  const delegated = spawnSync(wrapper, ['--set-rpath', '$ORIGIN', appElf], {
    encoding: 'utf8',
    env,
  });
  assert.equal(delegated.status, 0, delegated.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
    `argc=2[--print-rpath][${runtimeElf}]`,
    `argc=3[--set-rpath][$ORIGIN][${appElf}]`,
  ]);

  const failed = spawnSync(wrapper, ['--print-rpath', appElf], {
    encoding: 'utf8',
    env: { ...env, QWEN_TEST_PATCHELF_STATUS: '3' },
  });
  assert.equal(failed.status, 3);

  const missing = spawnSync(
    wrapper,
    ['--set-rpath', '$ORIGIN', path.join(runtimeElf, 'missing')],
    { encoding: 'utf8', env },
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Runtime ELF is missing/);
}

// 【補足】smoke-linux-installers.js の findLinuxInstallers / findRuntimeRoot を検証する。既定では AppImage と deb、
// ['rpm'] 指定時は rpm だけを探すこと、展開ツリーから manifest.json のあるランタイムを見つけること、
// 同種のインストーラーが 2 つ見つかったら曖昧なのでエラーにすること。
function testLinuxInstallerSmokeDiscovery(directory) {
  const bundleRoot = path.join(directory, 'bundle');
  const appImage = path.join(bundleRoot, 'appimage', 'Desktop.AppImage');
  const deb = path.join(bundleRoot, 'deb', 'desktop.deb');
  const rpm = path.join(
    bundleRoot,
    'rpm',
    'Qwen-Code-Desktop-0.1.0-1.x86_64.rpm',
  );
  fs.mkdirSync(path.dirname(appImage), { recursive: true });
  fs.mkdirSync(path.dirname(deb), { recursive: true });
  fs.mkdirSync(path.dirname(rpm), { recursive: true });
  fs.writeFileSync(appImage, 'appimage');
  fs.writeFileSync(deb, 'deb');
  fs.writeFileSync(rpm, 'rpm');
  assert.deepEqual(findLinuxInstallers(bundleRoot), { appImage, deb });
  assert.deepEqual(findLinuxInstallers(bundleRoot, ['rpm']), { rpm });

  const extractedRoot = path.join(directory, 'extracted');
  const runtimeRoot = path.join(
    extractedRoot,
    'usr',
    'lib',
    'Qwen Code Desktop',
    'runtime',
    'qwen-code',
  );
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), '{}');
  assert.equal(findRuntimeRoot(extractedRoot), runtimeRoot);

  fs.writeFileSync(path.join(bundleRoot, 'duplicate.AppImage'), 'duplicate');
  assert.throws(
    () => findLinuxInstallers(bundleRoot),
    /Expected one AppImage, found 2/,
  );
}

// 【補足】smoke-linux-installers.js のコマンドライン引数パーサー parseInstallerArgs を検証する。
// 正常系 2 パターンと、値の欠落・不正値・未知オプション・引数の組み合わせ違反（rpm には --expect-glibc が必須、
// その逆も不可）がそれぞれ適切なメッセージで例外になること。
function testLinuxInstallerSmokeArguments() {
  assert.deepEqual(parseInstallerArgs(['bundle']), {
    bundleRoot: 'bundle',
    required: ['appImage', 'deb'],
    expectGlibc: '',
  });
  assert.deepEqual(
    parseInstallerArgs([
      'bundle',
      '--require',
      'rpm',
      '--expect-glibc',
      '2.43',
    ]),
    {
      bundleRoot: 'bundle',
      required: ['rpm'],
      expectGlibc: '2.43',
    },
  );
  for (const [argv, message] of [
    [['bundle', '--require'], /--require needs/],
    [['bundle', '--require', 'msi'], /--require accepts/],
    [['bundle', '--expect-glibc'], /--expect-glibc needs/],
    [['bundle', '--expect-glibc', 'latest'], /--expect-glibc needs/],
    [['bundle', '--unknown'], /Unknown installer smoke option/],
    [['first', 'second'], /Expected one bundle root/],
    [['bundle', '--require', 'rpm'], /RPM smoke checks require --expect-glibc/],
    [
      ['bundle', '--expect-glibc', '2.43'],
      /--expect-glibc is only valid with --require rpm/,
    ],
  ]) {
    assert.throws(() => parseInstallerArgs(argv), message);
  }
}

// 【補足】rpm パッケージの依存関係チェック verifyRpmDependencies を検証する。rpm コマンドの代わりに
// runWith が返す偽の実行関数（依存性注入）を渡し、アーキテクチャ・依存ライブラリ・同梱ファイルの出力を差し替える。
// 正常な rpm は通り、noarch、WebKitGTK 依存の欠落、glibc 要件の欠落、WebKitGTK の同梱、
// 想定より新しい glibc の要求はそれぞれエラーになること。
function testRpmDependencyVerification() {
  const installer = '/tmp/qwen-code.rpm';
  const runWith =
    ({ arch = 'x86_64', requires, files }) =>
    (command, args) => {
      assert.equal(command, 'rpm');
      if (args[0] === '-qpl') return `${files.join('\n')}\n`;
      if (args[1] === '--qf') return `${arch}\n`;
      if (args[1] === '--requires') return `${requires.join('\n')}\n`;
      throw new Error(`Unexpected rpm arguments: ${args.join(' ')}`);
    };
  const valid = {
    requires: [
      'libwebkit2gtk-4.1.so.0()(64bit)',
      'glibc >= 2.39',
      'GLIBC_2.34()(64bit)',
    ],
    files: [
      '/usr/bin/qwen-code-desktop',
      '/usr/lib/Qwen Code Desktop/runtime/qwen-code/lib/cli-entry.js',
    ],
  };

  verifyRpmDependencies(installer, '2.39', runWith(valid));
  verifyRpmDependencies(installer, '2.43', runWith(valid));

  for (const [overrides, message] of [
    [{ arch: 'noarch' }, /native architecture/],
    [
      {
        ...valid,
        requires: ['glibc >= 2.39'],
      },
      /must require libwebkit2gtk-4\.1\.so\.0/,
    ],
    [
      {
        ...valid,
        requires: valid.requires.filter(
          (entry) => !entry.startsWith('GLIBC_') && !entry.startsWith('glibc'),
        ),
      },
      /must declare a glibc requirement/,
    ],
    [
      {
        ...valid,
        files: [
          ...valid.files,
          '/usr/lib/Qwen Code Desktop/libwebkit2gtk-4.1.so.0',
        ],
      },
      /must not carry its own WebKitGTK library/,
    ],
    [
      {
        ...valid,
        requires: [...valid.requires, 'glibc >= 2.43'],
      },
      /no newer than 2\.39/,
    ],
  ]) {
    assert.throws(
      () => verifyRpmDependencies(installer, '2.39', runWith(overrides)),
      message,
    );
  }
}

// 【補足】AppImage の依存閉包（同梱 ELF が必要とする共有ライブラリが、同梱物かホストの基本ライブラリで
// すべて満たされるか）を検査する verifyAppImageClosure を検証する。PATH の先頭に偽の readelf を置き、
// 各 ELF の NEEDED（依存ライブラリ）出力を差し替えて、不足・ホスト基本ライブラリの同梱などのケースを再現する。
// PATH は finally で元に戻す。
function testAppImageDependencyClosure(directory, canSpawnShebang) {
  if (!canSpawnShebang) {
    console.log('SKIP AppImage dependency closure: shebang unavailable');
    return;
  }
  const extractedRoot = path.join(directory, 'extracted');
  const binaryDirectory = path.join(directory, 'bin');
  const fakeReadelf = path.join(binaryDirectory, 'readelf');
  fs.mkdirSync(path.join(extractedRoot, 'usr', 'lib'), { recursive: true });
  fs.mkdirSync(binaryDirectory, { recursive: true });
  const writeElf = (relative) => {
    const file = path.join(extractedRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    return file;
  };
  const executable = writeElf('usr/bin/qwen-code-desktop');
  const bundledLibrary = writeElf('usr/lib/libbundled.so');
  fs.writeFileSync(path.join(extractedRoot, 'README'), 'not an ELF');
  fs.writeFileSync(
    fakeReadelf,
    [
      '#!/usr/bin/env sh',
      'case "$2" in',
      '  *qwen-code-desktop)',
      "    printf '  (NEEDED) Shared library: [libbundled.so]\\\\n'",
      "    printf '  (NEEDED) Shared library: [libc.so.6]\\\\n'",
      '    ;;',
      '  *libbundled.so)',
      "    printf '  (NEEDED) Shared library: [libmystery.so.1]\\\\n'",
      '    ;;',
      'esac',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakeReadelf, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binaryDirectory}:${previousPath}`;
  try {
    assert.equal(fs.existsSync(executable), true);
    assert.equal(fs.existsSync(bundledLibrary), true);
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage dependency closure is incomplete: libmystery\.so\.1/,
    );
    fs.writeFileSync(
      path.join(extractedRoot, 'usr', 'lib', 'libmystery.so.1'),
      '',
    );
    verifyAppImageClosure(extractedRoot);
    // libwayland-client.so.0 is host-baseline, so an image that passes it
    // through shadows the host copy under the AppImage's LD_LIBRARY_PATH,
    // breaking the host libEGL_mesa.so.0 (issue #18486). The copy is filed
    // under the Debian multiarch directory rather than usr/lib, so the error
    // has to name where it sits: the extraction tree is deleted before anyone
    // reads the message.
    //
    // 日本語
    // libwayland-client.so.0 はホストが必ず持つ基本ライブラリなので、イメージに同梱すると AppImage の
    // LD_LIBRARY_PATH によってホスト側のコピーが隠され、ホストの libEGL_mesa.so.0 が壊れる（issue #18486）。
    // このコピーは usr/lib ではなく Debian の multiarch ディレクトリに置かれるため、エラーには置き場所を
    // 含める必要がある（メッセージが読まれる前に展開ツリーは削除されてしまう）。
    writeElf('usr/lib/x86_64-linux-gnu/libwayland-client.so.0');
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage must not bundle host-baseline libraries: usr\/lib\/x86_64-linux-gnu\/libwayland-client\.so\.0\./,
    );
    fs.rmSync(
      path.join(
        extractedRoot,
        'usr/lib/x86_64-linux-gnu/libwayland-client.so.0',
      ),
    );
    fs.rmdirSync(path.join(extractedRoot, 'usr/lib/x86_64-linux-gnu'));
    // The wayland siblings resolve from the host too, so a GTK or WebKitGTK
    // library can depend on them without carrying a copy; that image passes
    // closure only because nothing else is missing.
    // wayland 系の兄弟ライブラリもホストから解決されるので、GTK や WebKitGTK のライブラリはコピーを同梱せずに
    // それらへ依存できる。下のイメージが閉包チェックを通るのは、他に不足が無い場合に限られる。
    fs.rmSync(bundledLibrary);
    const gdk = writeElf('usr/lib/libgdk-3.so.0');
    fs.writeFileSync(
      fakeReadelf,
      [
        '#!/usr/bin/env sh',
        'case "$2" in',
        `  ${gdk})`,
        "    printf '  (NEEDED) Shared library: [libwayland-egl.so.1]\\n'",
        "    printf '  (NEEDED) Shared library: [libportal.so.0]\\n'",
        '    ;;',
        'esac',
        '',
      ].join('\n'),
    );
    assert.throws(
      () => verifyAppImageClosure(extractedRoot),
      /AppImage dependency closure is incomplete: libportal\.so\.0$/,
    );
    fs.writeFileSync(
      path.join(extractedRoot, 'usr', 'lib', 'libportal.so.0'),
      '',
    );
    verifyAppImageClosure(extractedRoot);
    // Every sibling must resolve from the host on its own, and a copy inside
    // the image shadows it just like a bundled libwayland-client.so.0 does.
    // Listed literally rather than looped over HOST_PROVIDED_SONAMES, so an
    // entry dropped from that set fails here instead of at release time.
    //
    // 日本語
    // 兄弟ライブラリはどれも単独でホストから解決できなければならず、イメージ内のコピーは同梱した
    // libwayland-client.so.0 と同じくホスト側を隠してしまう。HOST_PROVIDED_SONAMES をループで回さず
    // 名前を直接列挙しているのは、その集合から項目が消えたときにリリース時ではなくここで失敗させるため。
    fs.rmSync(gdk);
    for (const soname of [
      'libwayland-cursor.so.0',
      'libwayland-egl.so.1',
      'libwayland-server.so.0',
    ]) {
      fs.writeFileSync(
        fakeReadelf,
        [
          '#!/usr/bin/env sh',
          'case "$2" in',
          `  ${executable})`,
          `    printf '  (NEEDED) Shared library: [${soname}]\\\\n'`,
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );
      verifyAppImageClosure(extractedRoot);
      const library = writeElf(`usr/lib/${soname}`);
      assert.throws(
        () => verifyAppImageClosure(extractedRoot),
        new RegExp(
          `AppImage must not bundle host-baseline libraries: usr/lib/${soname.replaceAll('.', '\\.')}\\. ` +
            'Stop linuxdeploy from copying them at packaging time, e\\.g\\. `linuxdeploy --exclude-library=<soname>`',
        ),
      );
      fs.rmSync(library);
    }
  } finally {
    process.env.PATH = previousPath;
  }
}

// 【補足】runtime-smoke-checks.js / smoke-linux-installers.js のランタイム整合性検査を検証する。
// 一時ディレクトリに最小構成の同梱ランタイム（manifest.json、node、cli-entry.js、web-shell、generated-ui、ripgrep）と
// その SHA-256 チェックサム（checksums.json）を作り、正常時に manifest が返ることを確認した後、
// ファイルの欠落・チェックサムの欠落・manifest の必須項目欠落・内容改ざん・ripgrep の欠落や
// 未対応ターゲット・実行権限なし・バージョン確認失敗をそれぞれ 1 つずつ作ってはエラーを確認し、元に戻す。
function testRuntimeSmokeChecks(directory, canSpawnShebang) {
  const runtimeRoot = path.join(directory, 'runtime', 'qwen-code');
  const manifest = {
    name: '@qwen-code/qwen-code',
    desktopVersion: '0.0.0-test',
    qwenCodeVersion: '0.0.0-test',
    qwenCodeCommit: 'test-commit',
    target: 'linux-x64',
    node: process.version,
    builtAt: '2026-10-08T00:00:00.000Z',
  };
  const files = new Map([
    ['manifest.json', `${JSON.stringify(manifest)}\n`],
    ['LICENSE', 'license\n'],
    ['NOTICE', 'notice\n'],
    ['node/LICENSE', 'node license\n'],
    ['node/bin/node', "#!/usr/bin/env sh\nprintf 'v22.0.0\\n'\n"],
    ['lib/cli-entry.js', ''],
    ['lib/web-shell/index.html', '<div id="root"></div>\n'],
    ['lib/generated-ui/main.js', '// bundled Generated UI\n'],
    ['lib/generated-ui/app.html', '<html></html>\n'],
    ['lib/generated-ui/skills/generated-ui/SKILL.md', '# Generated UI\n'],
    ['lib/generated-ui/THIRD_PARTY_NOTICES.txt', 'third-party licenses\n'],
    [
      'lib/vendor/ripgrep/x64-linux/rg',
      "#!/usr/bin/env sh\nprintf 'ripgrep 15.0.0\\n'\n",
    ],
  ]);
  for (const [relative, contents] of files) {
    const file = path.join(runtimeRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const ripgrep = path.join(
    runtimeRoot,
    'lib',
    'vendor',
    'ripgrep',
    'x64-linux',
    'rg',
  );
  const node = path.join(runtimeRoot, 'node', 'bin', 'node');
  fs.chmodSync(node, 0o755);
  fs.chmodSync(ripgrep, 0o755);
  const checksums = Object.fromEntries(
    [...files.keys()].map((relative) => [
      relative,
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(runtimeRoot, relative)))
        .digest('hex'),
    ]),
  );
  fs.writeFileSync(
    path.join(runtimeRoot, 'checksums.json'),
    `${JSON.stringify(checksums)}\n`,
  );

  assert.deepEqual(verifyRuntimeIntegrity(runtimeRoot), manifest);

  const checksumsPath = path.join(runtimeRoot, 'checksums.json');
  const webShell = path.join(runtimeRoot, 'lib', 'web-shell', 'index.html');
  const hiddenWebShell = `${webShell}.missing`;
  const checksumsWithoutWebShell = { ...checksums };
  delete checksumsWithoutWebShell['lib/web-shell/index.html'];
  fs.writeFileSync(
    checksumsPath,
    `${JSON.stringify(checksumsWithoutWebShell)}\n`,
  );
  fs.renameSync(webShell, hiddenWebShell);
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Bundled runtime file is missing: lib\/web-shell\/index\.html/,
  );
  fs.renameSync(hiddenWebShell, webShell);
  fs.writeFileSync(checksumsPath, `${JSON.stringify(checksums)}\n`);

  const generatedUiAssets = [
    'lib/generated-ui/main.js',
    'lib/generated-ui/app.html',
    'lib/generated-ui/skills/generated-ui/SKILL.md',
    'lib/generated-ui/THIRD_PARTY_NOTICES.txt',
  ];
  for (const relative of generatedUiAssets) {
    const asset = path.join(runtimeRoot, relative);
    fs.renameSync(asset, `${asset}.missing`);
    assert.throws(
      () => verifyRuntimeIntegrity(runtimeRoot),
      /Bundled runtime file is missing: lib\/generated-ui\//,
    );
    fs.renameSync(`${asset}.missing`, asset);
    const incompleteChecksums = { ...checksums };
    delete incompleteChecksums[relative];
    fs.writeFileSync(checksumsPath, `${JSON.stringify(incompleteChecksums)}\n`);
    assert.throws(
      () => verifyRuntimeIntegrity(runtimeRoot),
      /Bundled runtime checksum is missing: lib\/generated-ui\//,
    );
    fs.writeFileSync(checksumsPath, `${JSON.stringify(checksums)}\n`);
  }

  const hiddenNode = `${node}.missing`;
  fs.renameSync(node, hiddenNode);
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Checksummed runtime file is missing: node\/bin\/node/,
  );
  fs.renameSync(hiddenNode, node);

  const incompleteManifest = { ...manifest };
  delete incompleteManifest.desktopVersion;
  fs.writeFileSync(
    path.join(runtimeRoot, 'manifest.json'),
    `${JSON.stringify(incompleteManifest)}\n`,
  );
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Runtime manifest is missing desktopVersion/,
  );
  fs.writeFileSync(
    path.join(runtimeRoot, 'manifest.json'),
    files.get('manifest.json'),
  );

  fs.writeFileSync(path.join(runtimeRoot, 'LICENSE'), 'mutated license\n');
  fs.writeFileSync(path.join(runtimeRoot, 'NOTICE'), 'mutated notice\n');
  assert.throws(
    () => verifyRuntimeIntegrity(runtimeRoot),
    /Bundled runtime checksum mismatch: LICENSE, NOTICE/,
  );
  fs.writeFileSync(path.join(runtimeRoot, 'LICENSE'), files.get('LICENSE'));
  fs.writeFileSync(path.join(runtimeRoot, 'NOTICE'), files.get('NOTICE'));

  const ripgrepHidden = `${ripgrep}.missing`;
  fs.renameSync(ripgrep, ripgrepHidden);
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, manifest.target),
    /Bundled ripgrep is missing for linux-x64/,
  );
  fs.renameSync(ripgrepHidden, ripgrep);
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, 'linux-x64-musl'),
    /Unsupported desktop target/,
  );

  if (!canSpawnShebang) {
    console.log('SKIP runtime executables: shebang execution unavailable');
    return;
  }
  verifyExtractedRuntime(directory);

  fs.chmodSync(node, 0o644);
  assert.throws(
    () => verifyExtractedRuntime(directory),
    /Bundled runtime node is not runnable/,
  );
  fs.chmodSync(node, 0o755);

  fs.writeFileSync(ripgrep, "#!/usr/bin/env sh\nprintf 'unexpected\\n'\n");
  assert.throws(
    () => verifyBundledRipgrep(runtimeRoot, manifest.target),
    /Bundled ripgrep failed its version probe/,
  );
}

// 【補足】prepare-runtime.js のターゲット対応を検証する。ソースから NODE_PTY_PREBUILD_PACKAGE の Map リテラルや
// desktopTarget() の許可リストを正規表現で切り出し、vm で評価して実際の値として比較する（スクリプトを import せずに
// 内部定数を検査する工夫）。また OpenTUI のネイティブ資産を対象ターゲット分だけ残すコード片を、
// 全ターゲットについて一時ディレクトリ上で実際に実行して確認する。
function testRuntimeTargetMappings() {
  const prepareRuntime = fs.readFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    'utf8',
  );
  const literal =
    /const NODE_PTY_PREBUILD_PACKAGE = new Map\(\[([\s\S]*?)\]\);/.exec(
      prepareRuntime,
    );
  assert.ok(
    literal,
    'runtime preparation must map desktop targets to node-pty prebuild packages',
  );
  const mapping = vm.runInNewContext(`new Map([${literal[1]}])`);
  const allowList = /!\[\s*([\s\S]*?)\]\.includes\(resolved\)/.exec(
    prepareRuntime,
  );
  assert.ok(allowList, 'desktopTarget() must keep validating its targets');
  const supported = vm.runInNewContext(`[${allowList[1]}]`);
  assert.deepEqual(
    [...mapping.keys()].sort(),
    [...supported].sort(),
    'every target desktopTarget() accepts needs a node-pty prebuild package',
  );
  for (const target of supported) {
    // The wrapper requires `@lydell/node-pty-${process.platform}-${process.arch}`
    // at runtime, and the standalone packager keys Windows as 'win-x64': reusing
    // that map here would stage '@lydell/node-pty-undefined' for 'win32-x64'.
    // ラッパーは実行時に `@lydell/node-pty-${process.platform}-${process.arch}` を require するが、
    // スタンドアロン用のパッケージャーは Windows を 'win-x64' と表す。その対応表を流用すると
    // 'win32-x64' に対して '@lydell/node-pty-undefined' を配置してしまう。
    assert.equal(
      mapping.get(target),
      `@lydell/node-pty-${target}`,
      `${target} must stage the prebuild package its own wrapper requires`,
    );
  }

  const assetFilter =
    /const opentuiScope =[\s\S]*?(?=\n {2}stageNodePty\(target\);)/.exec(
      prepareRuntime,
    )?.[0];
  assert.ok(
    assetFilter,
    'the final copied runtime must filter OpenTUI native targets',
  );
  for (const target of supported) {
    const libDir = path.join(root, 'opentui-targets', target);
    const scope = path.join(libDir, 'opentui-assets', '@opentui');
    for (const candidate of supported) {
      const directory = path.join(scope, `core-${candidate}`);
      fs.mkdirSync(directory, { recursive: true });
      const library = candidate.startsWith('darwin')
        ? 'libopentui.dylib'
        : candidate.startsWith('win32')
          ? 'opentui.dll'
          : 'libopentui.so';
      fs.writeFileSync(path.join(directory, library), candidate);
    }
    fs.mkdirSync(path.join(scope, 'core'), { recursive: true });
    fs.writeFileSync(path.join(scope, 'core', 'parser.worker.js'), 'common');
    // Run the actual preparation block against disk for every release target;
    // the full cross-build preparation fixture below verifies its call site.
    // 実際の準備処理のコード片を、各リリースターゲットについてディスク上で実行する。
    // 呼び出し位置が正しいかは、後述のクロスビルド準備の総合テスト（testRuntimePreparation）で確認する。
    vm.runInNewContext(assetFilter, { fs, path, libDir, target });
    assert.deepEqual(fs.readdirSync(scope).sort(), ['core', `core-${target}`]);
    assert.equal(
      fs.readFileSync(path.join(scope, 'core', 'parser.worker.js'), 'utf8'),
      'common',
    );
    assert.equal(fs.readdirSync(path.join(scope, `core-${target}`)).length, 1);
  }

  const runtimeSmokeChecks = fs.readFileSync(
    path.join(packageDir, 'scripts', 'runtime-smoke-checks.js'),
    'utf8',
  );
  const ripgrepLiteral =
    /const ripgrepByTarget = new Map\(\[([\s\S]*?)\]\);/.exec(
      runtimeSmokeChecks,
    );
  assert.ok(
    ripgrepLiteral,
    'runtime smoke checks must map desktop targets to bundled ripgrep binaries',
  );
  const ripgrepMapping = vm.runInNewContext(`new Map([${ripgrepLiteral[1]}])`);
  assert.deepEqual(
    [...ripgrepMapping.keys()].sort(),
    [...supported].sort(),
    'every target desktopTarget() accepts needs a bundled ripgrep binary',
  );
  for (const target of supported) {
    const targetPath = ripgrepMapping.get(target);
    assert.ok(
      fs
        .statSync(
          path.join(
            repoRoot,
            'packages',
            'core',
            'vendor',
            'ripgrep',
            ...targetPath,
          ),
          { throwIfNoEntry: false },
        )
        ?.isFile(),
      `${target} must point to a bundled ripgrep binary`,
    );
  }

  // Cross-built prebuilds must stay exact so staging fetches the same version
  // that the frozen root install verified (#11872).
  // クロスビルド用の prebuild は厳密なバージョン指定のままにし、ステージング時にルートの frozen install
  // （lockfile 固定のインストール）で検証済みと同じバージョンを取得させる（#11872）。
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  );
  assert.match(
    rootPackage.optionalDependencies?.['@lydell/node-pty-darwin-x64'],
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    'the darwin-x64 prebuild must stay pinned so a cross-building leg can fetch its locked version',
  );
}

// 【補足】prepare-runtime.js（同梱ランタイムの組み立てスクリプト）を、一時ディレクトリ上の偽リポジトリに対して
// 実際に子プロセスで実行する総合テスト。外部通信と npm は差し替える:
// - fetch: NODE_OPTIONS の --import で mock-fetch.mjs を先読みさせ、globalThis.fetch を置き換えて
//   Node.js アーカイブと SHASUMS256.txt をローカルファイルから返す（取得した URL は fetch.log に記録）
// - npm: npm_execpath を mock-npm.mjs に向け、渡された引数を記録しつつ --prefix 配下にパッケージを作る
// 検証の流れ:
// 1. 初回: キャッシュ無しで成功し、OpenTUI の資産が対象ターゲット分だけ残り、node-pty の prebuild・ripgrep・
//    generated-ui が配置されてチェックサムに含まれること。npm には対象ターゲットの固定版が --force 付きで渡ること
// 2. 2 回目: キャッシュ済みの Node.js アーカイブを使うこと
// 3. キャッシュ改ざん: チェックサム不一致を検知して再取得すること
// 4. node-pty の固定版が無い場合: 失敗せず警告して Web Terminal 抜きで続行すること
// 5. 組み立て途中の失敗: 既存のランタイムを壊さず、作業用の .prepare-* ディレクトリを残さないこと
function testRuntimePreparation(directory) {
  const testPackageDir = path.join(directory, 'packages', 'desktop');
  const testScript = path.join(testPackageDir, 'scripts', 'prepare-runtime.js');
  const sourceRoot = path.join(directory, 'source');
  const runtimeDir = path.join(testPackageDir, 'runtime');
  const cacheRoot = path.join(directory, 'cache');
  const nodeVersion = process.versions.node;
  // darwin-x64 on purpose: this test runs on a linux-x64 CI host, so the
  // target's prebuild can never come from a host node_modules — the same shape
  // as the release matrix's x86_64-apple-darwin leg, which cross-builds on an
  // arm64 macos-15 runner (#11872).
  // あえて darwin-x64 を対象にする。このテストは linux-x64 の CI ホストで動くので、対象の prebuild が
  // ホストの node_modules から来ることはありえない。arm64 の macos-15 ランナーでクロスビルドする
  // リリースマトリクスの x86_64-apple-darwin と同じ状況になる（#11872）。
  const archiveName = `node-v${nodeVersion}-darwin-x64.tar.gz`;
  const cacheDir = path.join(cacheRoot, `v${nodeVersion}`);
  const cachedArchivePath = path.join(cacheDir, archiveName);
  const archivePath = path.join(directory, archiveName);
  const checksumsPath = path.join(directory, 'SHASUMS256.txt');
  const fetchLog = path.join(directory, 'fetch.log');
  const fetchMock = path.join(directory, 'mock-fetch.mjs');
  const npmLog = path.join(directory, 'npm.log');
  const npmStub = path.join(directory, 'mock-npm.mjs');
  const extractedRoot = path.join(directory, `node-v${nodeVersion}-darwin-x64`);

  fs.mkdirSync(path.join(sourceRoot, 'dist', 'web-shell', 'assets'), {
    recursive: true,
  });
  // The exact pins staging resolves its package specs from.
  // ステージング時にパッケージ指定（name@version）を解決する元になる、厳密なバージョン固定。
  const nodePtyPins = {
    '@lydell/node-pty': '0.0.0-test',
    '@lydell/node-pty-darwin-x64': '0.0.0-test',
  };
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: nodePtyPins,
    }),
  );
  fs.mkdirSync(path.dirname(testScript), { recursive: true });
  fs.copyFileSync(
    path.join(packageDir, 'scripts', 'prepare-runtime.js'),
    testScript,
  );
  fs.writeFileSync(
    path.join(directory, '.nvmrc'),
    `${process.versions.node.split('.')[0]}\n`,
  );
  fs.writeFileSync(
    path.join(testPackageDir, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  fs.writeFileSync(path.join(testPackageDir, 'NOTICE'), 'test notice');
  fs.writeFileSync(path.join(sourceRoot, 'LICENSE'), 'test license');
  for (const file of [
    'cli.js',
    'cli-entry.js',
    path.join('web-shell', 'index.html'),
    path.join('web-shell', 'assets', 'app.js'),
    path.join('generated-ui', 'main.js'),
    path.join('generated-ui', 'app.html'),
    path.join('generated-ui', 'skills', 'generated-ui', 'SKILL.md'),
    path.join('generated-ui', 'THIRD_PARTY_NOTICES.txt'),
  ]) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, 'dist', file)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(sourceRoot, 'dist', file), 'test');
  }
  const sourceRipgrep = path.join(
    sourceRoot,
    'dist',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  fs.mkdirSync(path.dirname(sourceRipgrep), { recursive: true });
  fs.writeFileSync(sourceRipgrep, 'test ripgrep');
  const sourceOpenTui = path.join(
    sourceRoot,
    'dist',
    'opentui-assets',
    '@opentui',
  );
  for (const target of [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ]) {
    const directory = path.join(sourceOpenTui, `core-${target}`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'native-library'), target);
  }
  fs.mkdirSync(path.join(sourceOpenTui, 'core'), { recursive: true });
  fs.writeFileSync(
    path.join(sourceOpenTui, 'core', 'parser.worker.js'),
    'shared-worker',
  );
  // Staging installs the target's pinned packages into a throwaway prefix
  // instead of reading a host node_modules that cannot hold a cross-built
  // target's addon (#11872), so npm is stubbed: it records the argv it is
  // given and materializes those packages under --prefix. Nothing here creates
  // sourceRoot/node_modules, and the assertions below check it stays absent.
  //
  // 日本語
  // ステージングでは、クロスビルド対象のネイティブアドオンを持ちえないホストの node_modules を読まず、
  // 対象の固定版パッケージを使い捨てのプレフィックスにインストールする（#11872）。そのため npm をスタブにし、
  // 受け取った引数を記録して --prefix 配下にそのパッケージを作らせる。ここでは sourceRoot/node_modules を
  // 一切作らず、後のアサーションでそれが存在しないままであることを確認する。
  fs.writeFileSync(
    npmStub,
    `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.QWEN_TEST_NPM_LOG, JSON.stringify(args) + '\\n');
const modules = path.join(args[args.indexOf('--prefix') + 1], 'node_modules');
for (const spec of args.filter((arg) => arg.startsWith('@lydell/'))) {
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at);
  const dir = path.join(modules, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};\\n');
  const prebuild = name.slice('@lydell/node-pty-'.length);
  if (!prebuild) continue;
  const addonDir = path.join(dir, 'prebuilds', prebuild);
  fs.mkdirSync(addonDir, { recursive: true });
  fs.writeFileSync(path.join(addonDir, 'pty.node'), 'test addon');
  fs.writeFileSync(path.join(addonDir, 'pty.pdb'), 'test symbols');
}
`,
  );
  fs.mkdirSync(path.join(extractedRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(extractedRoot, 'bin', 'node'), 'node');
  fs.writeFileSync(path.join(extractedRoot, 'LICENSE'), 'node license');
  execFileSync('tar', [
    '-czf',
    archivePath,
    '-C',
    directory,
    path.basename(extractedRoot),
  ]);
  const archiveHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(archivePath))
    .digest('hex');
  fs.writeFileSync(checksumsPath, `${archiveHash}  ${archiveName}\n`);
  fs.writeFileSync(
    fetchMock,
    `import fs from 'node:fs';
globalThis.fetch = async (url) => {
  const value = String(url);
  const source = value.endsWith('/SHASUMS256.txt')
    ? process.env.QWEN_TEST_NODE_CHECKSUMS
    : process.env.QWEN_TEST_NODE_ARCHIVE;
  fs.appendFileSync(process.env.QWEN_TEST_FETCH_LOG, value + '\\n');
  return new Response(fs.readFileSync(source), { status: 200 });
};
`,
  );

  const env = {
    ...process.env,
    QWEN_CODE_COMMIT: 'test-commit',
    QWEN_CODE_ROOT: sourceRoot,
    QWEN_DESKTOP_NODE_CACHE_DIR: cacheRoot,
    QWEN_DESKTOP_SKIP_BUILD: '1',
    QWEN_DESKTOP_TARGET: 'x86_64-apple-darwin',
    QWEN_TEST_FETCH_LOG: fetchLog,
    QWEN_TEST_NPM_LOG: npmLog,
    QWEN_TEST_NODE_ARCHIVE: archivePath,
    QWEN_TEST_NODE_CHECKSUMS: checksumsPath,
    NODE_OPTIONS: [
      process.env.NODE_OPTIONS,
      `--import=${pathToFileURL(fetchMock).href}`,
    ]
      .filter(Boolean)
      .join(' '),
    npm_execpath: npmStub,
  };
  const first = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Using cached Node\.js runtime/);
  assert.ok(fs.existsSync(cachedArchivePath));
  assert.ok(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'checksums.json')),
  );
  const stagedOpenTui = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'opentui-assets',
    '@opentui',
  );
  assert.deepEqual(fs.readdirSync(stagedOpenTui).sort(), [
    'core',
    'core-darwin-x64',
  ]);
  assert.equal(
    fs.readFileSync(
      path.join(stagedOpenTui, 'core-darwin-x64', 'native-library'),
      'utf8',
    ),
    'darwin-x64',
  );
  assert.equal(
    fs.readFileSync(
      path.join(stagedOpenTui, 'core', 'parser.worker.js'),
      'utf8',
    ),
    'shared-worker',
  );
  assert.equal(
    fs.readdirSync(sourceOpenTui).length,
    6,
    'filter only the owned copied runtime, not the reusable dist',
  );

  // The Web Terminal resolves its PTY backend from lib/, so the runtime has to
  // carry the wrapper and this target's prebuild under lib/node_modules
  // (#11872).
  // Web Terminal は PTY バックエンドを lib/ から解決するので、ランタイムはラッパーと対象ターゲットの
  // prebuild を lib/node_modules 配下に持っていなければならない（#11872）。
  const stagedLydellDir = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'node_modules',
    '@lydell',
  );
  assert.equal(
    fs.readFileSync(path.join(stagedLydellDir, 'node-pty', 'index.js'), 'utf8'),
    'module.exports = {};\n',
  );
  const stagedAddon = path.join(
    stagedLydellDir,
    'node-pty-darwin-x64',
    'prebuilds',
    'darwin-x64',
    'pty.node',
  );
  assert.ok(fs.existsSync(stagedAddon));
  assert.equal(
    fs.existsSync(path.join(path.dirname(stagedAddon), 'pty.pdb')),
    false,
    'debug symbols must not be bundled into the runtime',
  );
  const stagedChecksums = JSON.parse(
    fs.readFileSync(
      path.join(runtimeDir, 'qwen-code', 'checksums.json'),
      'utf8',
    ),
  );
  for (const relative of [
    'lib/generated-ui/main.js',
    'lib/generated-ui/app.html',
    'lib/generated-ui/skills/generated-ui/SKILL.md',
    'lib/generated-ui/THIRD_PARTY_NOTICES.txt',
  ]) {
    assert.equal(
      fs.readFileSync(path.join(runtimeDir, 'qwen-code', relative), 'utf8'),
      'test',
    );
    assert.equal(
      stagedChecksums[relative],
      crypto.createHash('sha256').update('test').digest('hex'),
    );
  }
  assert.equal(
    stagedChecksums[
      'lib/node_modules/@lydell/node-pty-darwin-x64/prebuilds/darwin-x64/pty.node'
    ],
    crypto.createHash('sha256').update('test addon').digest('hex'),
    'the staged prebuild must be checksummed so signing refresh and smoke verification cover it',
  );
  const stagedRipgrep = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'vendor',
    'ripgrep',
    'x64-darwin',
    'rg',
  );
  assert.equal(fs.readFileSync(stagedRipgrep, 'utf8'), 'test ripgrep');
  assert.equal(
    stagedChecksums['lib/vendor/ripgrep/x64-darwin/rg'],
    crypto.createHash('sha256').update('test ripgrep').digest('hex'),
    'the target ripgrep binary must be staged and checksummed',
  );

  // ...and it has to get there by fetching the TARGET's pinned package, at the
  // version package.json pins, not out of a host node_modules that cannot
  // contain a darwin-x64 addon.
  // ……しかもそれは、darwin-x64 のアドオンを含みえないホストの node_modules からではなく、
  // package.json が固定したバージョンの「対象ターゲットの」パッケージを取得して配置されなければならない。
  const installs = fs
    .readFileSync(npmLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(installs.length, 1);
  assert.deepEqual(
    installs[0].filter((arg) => arg.startsWith('@lydell/')),
    ['@lydell/node-pty@0.0.0-test', '@lydell/node-pty-darwin-x64@0.0.0-test'],
  );
  assert.ok(
    installs[0].includes('--force'),
    'npm must be allowed to install a prebuild whose os/cpu do not match this host',
  );
  assert.equal(
    fs.existsSync(path.join(sourceRoot, 'node_modules')),
    false,
    'staging must not read or need a host node_modules',
  );

  // 【補足】2 回目の実行はキャッシュ済みアーカイブを使う。続けてキャッシュを改ざんし、
  // ハッシュ不一致を検知して再取得すること（改ざん版を使わず、キャッシュの SHASUMS256.txt も消すこと）を確認する。
  const second = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Using cached Node\.js runtime/);

  fs.appendFileSync(cachedArchivePath, 'tampered');
  const poisonedHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(cachedArchivePath))
    .digest('hex');
  fs.writeFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    `${poisonedHash}  ${archiveName}\n`,
  );
  const recoveredCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(recoveredCache.status, 0, recoveredCache.stderr);
  assert.doesNotMatch(recoveredCache.stdout, /Using cached Node\.js runtime/);
  const fetches = fs.readFileSync(fetchLog, 'utf8').trim().split('\n');
  assert.equal(fetches.filter((url) => url.endsWith(archiveName)).length, 2);
  assert.equal(
    fetches.filter((url) => url.endsWith('SHASUMS256.txt')).length,
    3,
  );
  assert.equal(fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')), false);

  // A target the repo pins nothing for must still produce a runtime: the
  // degrade arm fires on a dropped pin, not on an unknown target, and failing
  // there would trade a missing Web Terminal for no app at all (#11872).
  // Emptying optionalDependencies reproduces that for this fixture's target,
  // which desktopTarget() accepts.
  //
  // 日本語
  // リポジトリが何も固定していないターゲットでもランタイムは作れなければならない。縮退処理は未知のターゲットではなく
  // 固定版の欠落で発動するもので、そこで失敗すると「Web Terminal が無い」代わりに「アプリそのものが無い」ことになる
  // （#11872）。optionalDependencies を空にすると、desktopTarget() が受け付けるこのフィクスチャのターゲットで
  // その状況を再現できる。
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  const degraded = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.match(degraded.stderr, /@lydell\/node-pty is not pinned/);
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
  );

  // A missing target-specific prebuild pin should identify that package
  // instead of blaming the wrapper package, which remains pinned here.
  // ターゲット固有の prebuild の固定版が欠けている場合は、ここでは固定されたままのラッパーパッケージではなく、
  // 欠けている prebuild パッケージの名前を示すべきである。
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: { '@lydell/node-pty': '1.2.0-beta.10' },
    }),
  );
  const missingPrebuild = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(missingPrebuild.status, 0, missingPrebuild.stderr);
  assert.match(
    missingPrebuild.stderr,
    /@lydell\/node-pty-darwin-x64 is not pinned/,
  );

  // 【補足】最後に、既存ランタイムを .prepare-stranded/previous へ退避したまま中断した状態を作り、LICENSE を消して
  // 組み立てを失敗させる。失敗しても退避されていた既存ランタイム（marker 入り）が元の位置に戻り、
  // .prepare-* の作業ディレクトリが掃除されることを確認する。
  const marker = path.join(runtimeDir, 'qwen-code', 'complete-marker');
  fs.writeFileSync(marker, 'preserve me');
  const strandedRoot = path.join(runtimeDir, '.prepare-stranded');
  fs.mkdirSync(strandedRoot);
  fs.renameSync(
    path.join(runtimeDir, 'qwen-code'),
    path.join(strandedRoot, 'previous'),
  );
  fs.rmSync(path.join(sourceRoot, 'LICENSE'));
  const failed = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(failed.status, 0);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'preserve me');
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
  );
}

// 【補足】自動更新の設定を検証する。tauri.conf.json の更新フィード URL が国内ミラー（Aliyun OSS）→ GitHub の順であること、
// main.rs が更新確認にタイムアウトを設定し、QWEN_DESKTOP_DISABLE_UPDATES を読み、更新確認の非同期タスクを
// 起動する前にその無効化判定を行うこと（main.rs のソースを正規表現で検査する）。
function testUpdaterMirrorConfiguration() {
  assert.deepEqual(tauriConfig.plugins?.updater?.endpoints, [
    'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/desktop/latest/desktop-latest.json',
    'https://github.com/QwenLM/qwen-code/releases/download/desktop-latest/desktop-latest.json',
  ]);
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  assert.match(
    main,
    /const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs\(3\);/,
  );
  assert.match(
    main,
    /app\.updater_builder\(\)\s*\.timeout\(UPDATE_CHECK_TIMEOUT\)/,
  );
  assert.match(main, /"QWEN_DESKTOP_DISABLE_UPDATES"/);
  // The adapter must actually read the env var: without this pin, rewiring
  // updates_disabled() to any other source keeps every other gate green.
  // アダプター関数が実際に環境変数を読んでいることを確認する。これを固定しないと、updates_disabled() が
  // 別の情報源を読むよう書き換えられても他のチェックはすべて通ってしまう。
  assert.match(
    main,
    /fn updates_disabled\(\) -> bool \{\s*updates_disabled_value\(\s*std::env::var_os\(DISABLE_UPDATES_ENV\)\s*\.as_deref\(\)\s*,?\s*\)\s*\}/,
    'updates_disabled() must read DISABLE_UPDATES_ENV so the opt-out env var reaches the parser.',
  );
  // The gate must run before the task is spawned: moving it inside the task,
  // after check_for_update, would still phone home to the update feed.
  // 無効化判定はタスクを起動する前に行わなければならない。タスク内の check_for_update の後へ移すと、
  // 無効化していても更新フィードへの通信が発生してしまう。
  assert.match(
    main,
    /fn check_updates_silently\(app: AppHandle\) \{\s*if cfg!\(debug_assertions\) \|\| updates_disabled\(\) \{\s*return;\s*\}\s*tauri::async_runtime::spawn\(/,
  );
  assert.equal((main.match(/check_for_update\(&app\)/g) ?? []).length, 2);
}

// 【補足】Tauri の IPC 権限（capabilities）設定を検証する。権限管理の要となるテスト:
// - 起動画面用の bootstrap 権限はローカル（アプリ同梱ページ）専用で、remote を持たず、許可コマンドが固定リストどおり
// - build.rs の COMMANDS（アプリコマンドの ACL マニフェスト）と main.rs の generate_handler! の登録が一致し、
//   すべてのコマンドが bootstrap 権限で許可されている
// - デーモン配信の Web Shell 用権限（web-shell-external-url）は http://127.0.0.1:* だけに適用され、
//   外部 URL を開くこととズーム変更の 2 つしか許可しない
// - macOS のタイトルバー設定が main.rs に残っている
function testBootstrapBridgeConfiguration() {
  assert.equal(
    tauriConfig.app?.withGlobalTauri,
    true,
    'The Bootstrap UI requires window.__TAURI__ for desktop commands.',
  );
  assert.deepEqual(
    tauriConfig.app?.security?.capabilities,
    ['bootstrap', 'web-shell-external-url'],
    'The local bootstrap and remote Web Shell capabilities must be enabled.',
  );
  const capability = JSON.parse(
    fs.readFileSync(
      path.join(packageDir, 'src-tauri', 'capabilities', 'bootstrap.json'),
      'utf8',
    ),
  );
  assert.deepEqual(capability.windows, ['main']);
  assert.equal(
    capability.remote,
    undefined,
    'The bootstrap capability must not grant remote IPC access.',
  );
  assert.deepEqual(capability.permissions, [
    'core:event:allow-listen',
    'core:event:allow-unlisten',
    'core:window:allow-start-dragging',
    'allow-bootstrap-state',
    'allow-change-zoom',
    'allow-choose-workspace',
    'allow-install-update',
    'allow-open-logs',
    'allow-restart-runtime',
  ]);

  // Declaring an app ACL manifest makes every app command opt-in, so one that
  // is registered but missing from build.rs is denied at runtime with no build
  // error to point at it.
  // アプリの ACL マニフェストを宣言すると、すべてのアプリコマンドが明示的な許可制（opt-in）になる。
  // そのため登録済みでも build.rs に載っていないコマンドは、ビルドエラーも無いまま実行時に拒否される。
  const build = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'build.rs'),
    'utf8',
  );
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  // One class shared by both parsers, and wide enough for any Rust identifier.
  // If the two drift, or the class is narrower than the names it parses, a
  // command is dropped from `listed` and `registered` identically: deepEqual
  // still passes and the grant loop below never demands its capability, so a
  // command that is registered but ungranted ships green and is only denied at
  // runtime. Both parses stay bounded to the declaration slices, so the wide
  // class cannot pick up unrelated identifiers elsewhere in the file.
  //
  // 日本語
  // 両方のパーサーで同じ文字クラスを共有し、どんな Rust 識別子でも受け付けられる広さにする。
  // 両者がずれたり、文字クラスが実際の名前より狭かったりすると、あるコマンドが `listed` と `registered` の
  // 両方から同じように落ちる。すると deepEqual は通り、下の許可ループもその権限を要求しないので、
  // 登録済みなのに許可されていないコマンドが検査を通過して出荷され、実行時に初めて拒否される。
  // どちらの解析も宣言部分の切り出しに限定しているので、広い文字クラスがファイル内の無関係な識別子を拾うことはない。
  const COMMAND_NAME = '[A-Za-z0-9_]+';
  const commandsStart = build.indexOf('const COMMANDS');
  const listed = [
    ...build
      .slice(commandsStart, build.indexOf('];', commandsStart))
      .matchAll(new RegExp(`"(${COMMAND_NAME})"`, 'g')),
  ].map(([, command]) => command);
  const handlerStart = main.indexOf('generate_handler![');
  const registered = [
    ...main
      .slice(handlerStart, main.indexOf('])', handlerStart))
      .matchAll(new RegExp(`\\b(${COMMAND_NAME}),`, 'g')),
  ].map(([, command]) => command);
  assert.deepEqual(
    [...listed].sort(),
    [...registered].sort(),
    'build.rs must list exactly the commands main.rs registers.',
  );
  for (const command of listed) {
    assert.ok(
      capability.permissions.includes(`allow-${command.replaceAll('_', '-')}`),
      `The bootstrap capability must grant ${command}.`,
    );
  }
  assert.ok(
    registered.includes('change_zoom'),
    'The zoom shortcut script invokes change_zoom; renaming the command means renaming it there too.',
  );

  const webShellCapability = JSON.parse(
    fs.readFileSync(
      path.join(
        packageDir,
        'src-tauri',
        'capabilities',
        'web-shell-external-url.json',
      ),
      'utf8',
    ),
  );
  assert.equal(webShellCapability.local, false);
  assert.deepEqual(webShellCapability.remote, {
    urls: ['http://127.0.0.1:*'],
  });
  assert.deepEqual(webShellCapability.windows, ['main']);
  // The daemon-served page reaches exactly two things: the external-URL opener
  // and the zoom shortcut. The workspace, updater, and log commands stay
  // bootstrap-only.
  // デーモンが配信するページから使えるのは、外部 URL を開く機能とズームショートカットの 2 つだけ。
  // ワークスペース、更新、ログのコマンドは起動画面専用のままにする。
  assert.deepEqual(webShellCapability.permissions, [
    'core:window:allow-start-dragging',
    {
      identifier: 'opener:allow-open-url',
      allow: [{ url: 'http://*' }, { url: 'https://*' }, { url: 'mailto:*' }],
    },
    'allow-change-zoom',
  ]);

  assert.match(main, /title_bar_style\(tauri::TitleBarStyle::Overlay\)/);
  assert.match(main, /hidden_title\(true\)/);
  assert.match(main, /initialization_script\(MACOS_TITLEBAR_INIT_SCRIPT\)/);
}

// 【補足】main.rs の ZOOM_HOTKEY_SCRIPT（WebView に注入するズーム用 JS）を検証する。
// 1. main.rs の静的検査: スクリプトが注入され、保存済み倍率が起動時と各文書の読み込み完了時に適用されること
// 2. スクリプトを vm で実行し、偽の window（addEventListener を記録、__TAURI__.core.invoke を記録）に対して
//    キー入力・ホイールイベントを dispatch で送り、change_zoom の呼び出しと preventDefault / stopPropagation を確認する:
//    - Ctrl/Cmd + = + - 0 はズームし、それ以外のショートカットや Shift 付きホイール、通常スクロールは素通りさせる
//    - iframe（self !== top）ではリスナーを登録しない
//    - トラックパッドのピンチ（小さな deltaY の連続）は累積が閾値 60 に達したときに 1 段階だけズームする
//      （30 回 × -2 = -60 でちょうど 1 回、29 回では 0 回）。閾値の上下両側から固定する
function testZoomHotkeyScript() {
  const main = fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'src', 'main.rs'),
    'utf8',
  );
  const script = /const ZOOM_HOTKEY_SCRIPT: &str = r#"([\s\S]*?)"#;/.exec(
    main,
  )?.[1];
  assert.ok(script, 'main.rs must keep the zoom shortcut script.');
  // Simulating the constant proves nothing if the webview never receives it, so
  // pin the injection the same way the titlebar script is pinned above.
  // WebView に注入されていなければ定数をシミュレートしても何の証明にもならないので、
  // 上のタイトルバー用スクリプトと同じ方法で注入箇所を固定する。
  assert.match(main, /initialization_script\(ZOOM_HOTKEY_SCRIPT\)/);
  // Pinning only the injection would leave the persisted factor free to go
  // unapplied: both application sites discard their Result via `let _ =`, so
  // dropping either - or re-applying on Started, before the document exists -
  // ships green with no runtime error, and the README's "the chosen factor is
  // restored on the next launch" quietly stops being true.
  //
  // 日本語
  // 注入だけを固定すると、保存した倍率が適用されなくなっても気付けない。2 か所の適用箇所はどちらも
  // `let _ =` で Result を捨てているので、どちらかを消したり、文書がまだ無い Started で適用し直したりしても
  // 実行時エラーなしに検査を通過し、README の「選んだ倍率は次回起動時に復元される」がいつの間にか嘘になる。
  assert.match(main, /\.on_page_load\(/);
  assert.match(
    main,
    /PageLoadEvent::Finished/,
    'Zoom must be re-applied after the document finishes loading.',
  );
  assert.match(
    main,
    /webview\.set_zoom\(state\.settings\.zoom\(\)\.unwrap_or\(DEFAULT_ZOOM\)\)/,
    'on_page_load must apply the persisted factor to the webview.',
  );
  assert.match(
    main,
    /let _ = window\.set_zoom\(zoom\);/,
    'Startup must apply the persisted factor to the first document.',
  );

  const listeners = [];
  const invoked = [];
  const mainFrame = {};
  vm.runInNewContext(
    script,
    {
      window: {
        self: mainFrame,
        top: mainFrame,
        __TAURI__: {
          core: {
            invoke: async (command, args) => {
              invoked.push({ command, args });
            },
          },
        },
        addEventListener: (event, listener, options) => {
          listeners.push({ event, listener, options });
        },
      },
    },
    { timeout: 5000 },
  );

  const subframeListeners = [];
  vm.runInNewContext(
    script,
    {
      window: {
        self: {},
        top: {},
        addEventListener: (event) => subframeListeners.push(event),
      },
    },
    { timeout: 5000 },
  );
  assert.equal(
    subframeListeners.length,
    0,
    'Preview subframes must not install window zoom listeners.',
  );

  let stopped = false;
  const dispatch = (event, properties) => {
    const registered = listeners.find((entry) => entry.event === event);
    assert.ok(registered, `The script must listen for ${event}.`);
    let prevented = false;
    stopped = false;
    registered.listener({
      preventDefault: () => {
        prevented = true;
      },
      // Spied rather than left unstubbed: without it a stopPropagation() on any
      // path throws a TypeError before send() and the failure names the stub
      // instead of the gesture the script claims.
      // スタブを省かずスパイにしている。無いとどこかの経路で stopPropagation() を呼んだ時点で send() より前に
      // TypeError が投げられ、失敗メッセージがスクリプトの意図するジェスチャーではなくスタブを指してしまう。
      stopPropagation: () => {
        stopped = true;
      },
      ...properties,
    });
    return prevented;
  };

  assert.equal(
    listeners.find((entry) => entry.event === 'keydown').options,
    true,
    'The keydown listener must capture, so an editor that stops propagation cannot swallow the shortcut.',
  );
  // Read field by field: the options object comes from the vm realm, so it has
  // a different Object.prototype than a literal here.
  // フィールドごとに比較する。options オブジェクトは vm の別レルム（realm）で作られており、
  // ここで書いたリテラルとは Object.prototype が異なるため、deepEqual での丸ごと比較は使えない。
  const wheel = listeners.find((entry) => entry.event === 'wheel').options;
  assert.equal(wheel.capture, true);
  assert.equal(
    wheel.passive,
    false,
    'The wheel listener must stay non-passive to suppress the pinch gesture.',
  );

  for (const [properties, action] of [
    [{ metaKey: true, key: '=' }, 'in'],
    [{ ctrlKey: true, key: '+' }, 'in'],
    [{ ctrlKey: true, key: '-' }, 'out'],
    [{ metaKey: true, key: '0' }, 'reset'],
  ]) {
    assert.equal(dispatch('keydown', properties), true);
    assert.equal(invoked.at(-1).command, 'change_zoom');
    assert.equal(invoked.at(-1).args.action, action);
  }

  // Shortcuts the shell does not own must reach the page untouched.
  // シェルが扱わないショートカットは、手を加えずにページへ届けなければならない。
  const owned = invoked.length;
  for (const properties of [
    { ctrlKey: true, key: 'a' },
    { key: '=' },
    { altKey: true, metaKey: true, key: '=' },
  ]) {
    assert.equal(dispatch('keydown', properties), false);
  }
  assert.equal(invoked.length, owned);

  // A trackpad pinch reaches the page as a ctrlKey wheel event, in both
  // directions: one discrete notch stays exactly one zoom step.
  // トラックパッドのピンチは ctrlKey 付きの wheel イベントとしてページに届く。どちらの方向でも、
  // 1 ノッチ分の離散的な操作はちょうど 1 段階のズームになる。
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: -120 }), true);
  assert.equal(invoked.at(-1).command, 'change_zoom');
  assert.equal(invoked.at(-1).args.action, 'in');
  // Cancelling the default is not enough: the notch keeps propagating, and the
  // page's own wheel consumers then read a scroll that provably will not
  // happen. TranscriptViewport drops the selection and scroll anchor and pages
  // history in; MessageList marks user scroll intent.
  // 既定動作を取り消すだけでは足りない。ノッチのイベントは伝播を続け、ページ側の wheel ハンドラーが
  // 実際には起きないスクロールとして解釈してしまう。TranscriptViewport は選択とスクロール位置のアンカーを外して
  // 履歴を読み込み、MessageList はユーザーがスクロールしようとしたと記録する。
  assert.equal(
    stopped,
    true,
    'A committed zoom step must stop propagating to the page wheel consumers.',
  );
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: 120 }), true);
  assert.equal(invoked.at(-1).args.action, 'out');
  assert.equal(stopped, true, 'Both pinch directions must stop propagating.');
  // ctrl+shift+wheel is the horizontal-scroll gesture, not a pinch.
  // ctrl+shift+ホイールは横スクロールの操作であり、ピンチではない。
  assert.equal(
    dispatch('wheel', { ctrlKey: true, shiftKey: true, deltaY: -120 }),
    false,
    'ctrl+shift+wheel must reach the page instead of zooming.',
  );
  assert.equal(
    stopped,
    false,
    'ctrl+shift+wheel must keep propagating: the shell does not own it.',
  );
  assert.equal(dispatch('wheel', { deltaY: -120 }), false);
  assert.equal(
    stopped,
    false,
    'Plain scrolling must keep propagating, or the desktop shell loses transcript scroll, edge history loading and wheel intent.',
  );
  assert.equal(invoked.length, owned + 2);

  // A real pinch arrives as a burst of small deltas. Steps must follow the
  // accumulated movement, not the event count, or a gentle pinch sweeps the
  // factor to the clamp and the flusher persists it.
  // 実際のピンチは小さな差分の連続として届く。ズーム段階はイベント数ではなく累積移動量に従わなければならない。
  // さもないと軽いピンチでも倍率が上限まで振り切れ、定期保存処理がそれを保存してしまう。
  const burst = invoked.length;
  for (let event = 0; event < 30; event += 1) {
    dispatch('wheel', { ctrlKey: true, deltaY: -2 });
  }
  // Exact, not merely bounded from above. An upper bound alone passes both when
  // the threshold is lowered - a third of a mouse notch then buys a full step,
  // which is the clamp-sweeping outcome this comment says the accumulator
  // prevents - and when it is raised past the burst total, where the pinch path
  // is simply dead and emits nothing.
  //
  // 日本語
  // 上限だけでなく値を厳密に確認する。上限チェックだけだと、閾値が下げられた場合（マウス 1 ノッチの 3 分の 1 で
  // 1 段階進む、つまりこのアキュムレーターが防ぐはずの「上限まで振り切れる」状態）と、閾値が連続入力の合計を
  // 超えて引き上げられた場合（ピンチ経路が死んで何も出さない）の両方で通ってしまう。
  assert.equal(
    invoked.length - burst,
    1,
    `A 30-event pinch burst (-60) must emit exactly one zoom step, got ${
      invoked.length - burst
    }.`,
  );
  assert.equal(invoked.at(-1).args.action, 'in');

  // No vertical movement means nothing to zoom: the event, and the horizontal
  // scroll it belongs to, must pass through unowned.
  // 縦方向の移動が無ければズームするものは無い。そのイベントと、それが属する横スクロールは、
  // シェルが扱わずにそのまま通さなければならない。
  const afterBurst = invoked.length;
  assert.equal(dispatch('wheel', { ctrlKey: true, deltaY: 0 }), false);
  assert.equal(
    dispatch('wheel', { ctrlKey: true, deltaX: 50, deltaY: 0 }),
    false,
  );
  assert.equal(
    stopped,
    false,
    'A horizontal swipe carries no zoom: it and its scroll must pass through.',
  );
  assert.equal(invoked.length, afterBurst);

  // The other side of the threshold, which is what pins it from below: a burst
  // that stops one event short must buy nothing at all. It is already owned
  // though - preventDefault has cancelled its scroll on every event - so it
  // must stop propagating too, or the page's wheel consumers read a scroll that
  // cannot happen once per sub-threshold event while no zoom is emitted.
  //
  // 日本語
  // 閾値の反対側で、閾値を下から固定する確認。1 イベント足りない連続入力では何も起きてはならない。
  // ただしその入力はすでにシェルが扱っている（各イベントで preventDefault がスクロールを取り消している）ので、
  // 伝播も止めなければならない。さもないとズームが出ないまま、閾値未満のイベントごとに、ページ側の
  // wheel ハンドラーが起こりえないスクロールを読み取ってしまう。
  const subThreshold = invoked.length;
  for (let event = 0; event < 29; event += 1) {
    assert.equal(
      dispatch('wheel', { ctrlKey: true, deltaY: -2 }),
      true,
      'An owned sub-threshold pinch event must still cancel the native scroll.',
    );
  }
  assert.equal(
    invoked.length,
    subThreshold,
    `A sub-threshold burst (-58) must not zoom, got ${
      invoked.length - subThreshold
    }.`,
  );
  assert.equal(
    stopped,
    true,
    'An owned sub-threshold pinch must stop propagating to the page wheel consumers.',
  );
}

// 【補足】resolve-log-root.js の resolveLogRoot（OS ごとのデスクトップアプリのログ置き場の算出）を検証する。
// macOS は ~/Library/Logs/<appId>、Linux は <state>/<appId>/logs、Windows は %LOCALAPPDATA%\<appId>\logs で、
// Windows で LOCALAPPDATA が無ければエラー。さらに関数経由では確かめられない smoke-packaged.js の構造上の約束を
// ソースの正規表現で確認する。
function testResolveLogRoot() {
  const paths = {
    isolatedHome: path.join('/', 'home'),
    isolatedState: path.join('/', 'state'),
    appId: tauriConfig.identifier,
  };

  assert.equal(
    resolveLogRoot('darwin', {}, paths),
    path.join('/', 'home', 'Library', 'Logs', tauriConfig.identifier),
  );
  assert.equal(
    resolveLogRoot('linux', {}, paths),
    path.join('/', 'state', tauriConfig.identifier, 'logs'),
  );
  assert.equal(
    resolveLogRoot('win32', { LOCALAPPDATA: path.join('C:', 'x') }, paths),
    path.join('C:', 'x', tauriConfig.identifier, 'logs'),
  );
  assert.throws(
    () => resolveLogRoot('win32', {}, paths),
    /LOCALAPPDATA is required/,
  );

  // Structural invariants that cannot be tested through the exported helper:
  // the smoke must not override LOCALAPPDATA in the child env, and the
  // pre-spawn snapshot must precede the spawn call.
  // エクスポートされたヘルパー経由では確かめられない構造上の不変条件: スモークテストは子プロセスの環境で
  // LOCALAPPDATA を上書きしてはならず、起動前のスナップショット取得は spawn 呼び出しより前になければならない。
  const smoke = fs.readFileSync(
    path.join(packageDir, 'scripts', 'smoke-packaged.js'),
    'utf8',
  );
  assert.doesNotMatch(smoke, /^\s*LOCALAPPDATA:/m);
  assert.match(
    smoke,
    /QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE: '1'/,
    'Windows packaged smoke must not persist its temporary desktop state',
  );
  assert.match(
    smoke,
    /const logRoot = resolveLogRoot\(process\.platform, process\.env, \{/,
    'smoke must resolve log root via resolveLogRoot',
  );
  assert.match(
    smoke,
    /const appId = JSON\.parse\(\s*fs\.readFileSync\(\s*path\.join\(packageDir, 'src-tauri', 'tauri\.conf\.json'\),\s*'utf8',\s*\),\s*\)\.identifier;/,
    'smoke appId must be derived from the tauri.conf.json identifier',
  );
  const previousLogIndex = smoke.indexOf(
    'let previousLog = fs.readFileSync(logPath',
  );
  const spawnIndex = smoke.indexOf('const child = spawn(executable');
  assert.notEqual(previousLogIndex, -1, 'smoke must capture previousLog');
  assert.notEqual(spawnIndex, -1, 'smoke must spawn the child');
  assert.ok(
    previousLogIndex < spawnIndex,
    'previousLog must be captured before the child is spawned',
  );
  const readNewLogCalls = smoke.match(/const contents = readNewLog\(\)/g);
  assert.ok(
    readNewLogCalls && readNewLogCalls.length === 1,
    'the polling loop must be the only incremental readNewLog() call site',
  );
  assert.match(
    smoke,
    /console\.warn\([\s\S]*?previousLog = contents;/,
    'a rewritten log must warn and rebase the slice baseline',
  );
  assert.match(
    smoke,
    /const contents = fs\.readFileSync\(logPath, \{\s*encoding: 'utf8',\s*flag: 'a\+',\s*\}\);\s*throw smokeError\('Timed out waiting for packaged desktop runtime\.', contents\);/,
    'the timeout error must embed the full log, not the incremental delta',
  );
  assert.match(
    smoke,
    /sliceNewLog\(/,
    'smoke must slice the log via the tested sliceNewLog helper',
  );
  assert.match(
    smoke,
    /function smokeError[\s\S]*?Log: \$\{logPath\}/,
    'smokeError must embed the log path like the timeout error does',
  );
}

// 【補足】resolve-log-root.js の sliceNewLog（ログの増分だけを取り出す）を検証する。基準が空なら全文、
// 基準が先頭に一致すれば差分だけを返し、ログが書き直されて先頭が一致しなければ全文を返して基準を空に戻す。
function testSliceNewLog() {
  assert.deepEqual(sliceNewLog('hello', ''), {
    text: 'hello',
    baseline: '',
  });
  assert.deepEqual(sliceNewLog('hello world', 'hello'), {
    text: ' world',
    baseline: 'hello',
  });
  assert.deepEqual(sliceNewLog('new', 'old'), {
    text: 'new',
    baseline: '',
  });
}

// 【補足】.github/scripts/create-desktop-update-manifest.mjs（Tauri 自動更新用フィード desktop-latest.json の生成）を
// 偽の成果物と署名ファイル（.sig）で実際に実行して検証する:
// - 5 プラットフォームすべてが署名と GitHub Releases の URL 付きで出力される。--base-url でミラー URL に差し替えられる
// - --allow-missing-platform は「本当に成果物が無いとき」だけ欠落を許す（あれば通常どおり公開し警告も出さない）
// - 単一値のオプション（--version / --output）を重複指定したら後勝ちで上書きし、カンマ連結しない
// - 許可されていないプラットフォームの欠落はエラーにする、など
function testUpdateManifest(directory) {
  const assets = path.join(directory, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const artifacts = [
    'Qwen-Code-aarch64-apple-darwin.app.tar.gz',
    'Qwen-Code-x86_64-apple-darwin.app.tar.gz',
    'Qwen-Code_0.1.0_x64-setup.exe',
    'Qwen-Code_0.1.0_amd64.AppImage',
    'Qwen-Code_0.1.0_aarch64.AppImage',
  ];
  for (const artifact of artifacts) {
    assert.ok(
      !artifact.includes(' '),
      `Artifact name must not contain spaces: ${artifact}`,
    );
  }
  for (const artifact of artifacts) {
    fs.writeFileSync(path.join(assets, artifact), artifact);
    fs.writeFileSync(
      path.join(assets, `${artifact}.sig`),
      `signature:${artifact}\n`,
    );
  }
  const output = path.join(directory, 'desktop-latest.json');
  execFileSync(process.execPath, [
    manifestScript,
    '--assets',
    assets,
    '--repository',
    'QwenLM/qwen-code',
    '--tag',
    'desktop-v0.1.0',
    '--version',
    '0.1.0',
    '--output',
    output,
  ]);
  const manifest = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(manifest.version, '0.1.0');
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [
    'darwin-aarch64',
    'darwin-x86_64',
    'linux-aarch64',
    'linux-x86_64',
    'windows-x86_64',
  ]);
  for (const [platform, artifact] of [
    ['darwin-aarch64', artifacts[0]],
    ['darwin-x86_64', artifacts[1]],
    ['windows-x86_64', artifacts[2]],
    ['linux-x86_64', artifacts[3]],
    ['linux-aarch64', artifacts[4]],
  ]) {
    assert.equal(
      manifest.platforms[platform].signature,
      `signature:${artifact}`,
    );
    assert.equal(
      manifest.platforms[platform].url,
      `https://github.com/QwenLM/qwen-code/releases/download/desktop-v0.1.0/${encodeURIComponent(artifact)}`,
    );
  }

  execFileSync(process.execPath, [
    manifestScript,
    '--assets',
    assets,
    '--repository',
    'QwenLM/qwen-code',
    '--tag',
    'desktop-v0.1.0',
    '--version',
    '0.1.0',
    '--base-url',
    'https://mirror.example/desktop/v0.1.0/',
    '--output',
    output,
  ]);
  const mirrorManifest = JSON.parse(fs.readFileSync(output, 'utf8'));
  for (const [platform, artifact] of [
    ['darwin-aarch64', artifacts[0]],
    ['darwin-x86_64', artifacts[1]],
    ['windows-x86_64', artifacts[2]],
    ['linux-x86_64', artifacts[3]],
    ['linux-aarch64', artifacts[4]],
  ]) {
    assert.equal(
      mirrorManifest.platforms[platform].url,
      `https://mirror.example/desktop/v0.1.0/${encodeURIComponent(artifact)}`,
    );
  }

  // Re-mirroring an already-published release has to be able to reproduce the
  // feed that release shipped, so a platform it predates can be named as
  // optional -- by name, and only when it is genuinely absent (#12806).
  // `spawnOptions`/`outputValue` exist for the relative --output spelling both
  // production callers use (`cd`, then `--output desktop-latest.json`); every
  // other run here passes absolute paths and inherits this test's cwd.
  //
  // 日本語
  // 公開済みリリースを再ミラーする際には、そのリリースが出荷したフィードを再現できなければならない。
  // そのため、そのリリースより後に追加されたプラットフォームを、名前を指定して、かつ本当に存在しない場合に限り、
  // 任意（optional）扱いにできる（#12806）。`spawnOptions` / `outputValue` は、本番の 2 つの呼び出し元が使う
  // 相対パスの --output 指定（`cd` してから `--output desktop-latest.json`）のためにある。
  // ここでの他の実行はすべて絶対パスを渡し、このテストのカレントディレクトリを引き継ぐ。
  const spawnManifest = (spawnOptions, outputValue, ...extra) =>
    spawnSync(
      process.execPath,
      [
        manifestScript,
        '--assets',
        assets,
        '--repository',
        'QwenLM/qwen-code',
        '--tag',
        'desktop-v0.1.0',
        '--version',
        '0.1.0',
        '--output',
        outputValue,
        ...extra,
      ],
      { encoding: 'utf8', ...spawnOptions },
    );
  const runManifest = (...extra) => spawnManifest({}, output, ...extra);

  // Tolerated-and-present, which is the normal case on the only production
  // caller: sync-desktop-to-oss.yml passes --allow-missing-platform
  // linux-aarch64 on every SOURCE=release re-mirror, and from this release
  // onward that artifact is in the downloaded assets. Without this run the
  // `matches.length === 0 &&` conjunct is unpinned -- dropping it turns the
  // escape hatch into a blanket opt-out that omits the arm64 leg from the
  // mirror feed (the first updater endpoint) while the asset sits in the same
  // bucket, exits 0, and prints a warning that is false. That is #12806 again.
  //
  // 日本語
  // 「欠落を許容するが実際には存在する」ケース。これは唯一の本番の呼び出し元での通常ケースで、
  // sync-desktop-to-oss.yml は SOURCE=release の再ミラーのたびに --allow-missing-platform linux-aarch64 を渡し、
  // このリリース以降はその成果物がダウンロード済みアセットに含まれる。この実行が無いと `matches.length === 0 &&`
  // の条件が固定されない。それを消すと抜け道が無条件の除外になり、成果物が同じバケットにあるのに
  // ミラーのフィード（最初の更新エンドポイント）から arm64 が漏れ、終了コード 0 で偽の警告を出す。#12806 の再発である。
  const toleratedButPresent = runManifest(
    '--allow-missing-platform',
    'linux-aarch64',
  );
  assert.equal(toleratedButPresent.status, 0, toleratedButPresent.stderr);
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
    [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-aarch64',
      'linux-x86_64',
      'windows-x86_64',
    ],
    'a tolerated platform whose artifact did upload must still be published',
  );
  assert.doesNotMatch(
    toleratedButPresent.stdout,
    /::warning::/,
    'a tolerated platform that did upload must not be reported missing',
  );

  // Accumulation belongs to --allow-missing-platform alone. A duplicated
  // single-valued flag has to override: comma-joining it would put
  // `"version": "0.1.0,0.1.0"` in the signed feed, which the updater client
  // cannot parse as semver, and for --output it would write a file named
  // `<f>,<f>` so no feed exists at all -- both with the step exiting 0.
  //
  // 日本語
  // 値の蓄積は --allow-missing-platform だけのもの。単一値のフラグを重複指定したら上書きでなければならない。
  // カンマ連結すると、署名付きフィードに更新クライアントが semver として解釈できない
  // `"version": "0.1.0,0.1.0"` が入り、--output では `<f>,<f>` という名前のファイルに書いてフィード自体が
  // 存在しなくなる。どちらもステップは終了コード 0 で成功してしまう。
  const duplicatedVersion = runManifest('--version', '0.1.0');
  assert.equal(duplicatedVersion.status, 0, duplicatedVersion.stderr);
  assert.equal(
    JSON.parse(fs.readFileSync(output, 'utf8')).version,
    '0.1.0',
    'a repeated --version must override, not comma-join into the feed',
  );
  // Read the feed back the way duplicatedVersion does. On the absolute
  // fixture path a comma-joined --output dies with ENOENT for a parent that
  // does not exist, so `status === 0` only caught it by accident of the
  // fixture; deleting the feed first makes the assertion about where the run
  // wrote rather than about whether the write happened to fail.
  //
  // 日本語
  // duplicatedVersion と同じ方法でフィードを読み戻す。絶対パスのフィクスチャでは、カンマ連結された --output は
  // 存在しない親ディレクトリのため ENOENT で失敗するので、`status === 0` で検出できたのはフィクスチャの偶然に過ぎない。
  // 先にフィードを消しておくことで、「書き込みがたまたま失敗したか」ではなく「どこに書いたか」を確認するアサーションにする。
  fs.rmSync(output);
  const duplicatedOutput = runManifest('--output', output);
  assert.equal(
    duplicatedOutput.status,
    0,
    `a repeated --output must override, not write a comma-joined filename: ${duplicatedOutput.stderr}`,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(output, 'utf8')).version,
    '0.1.0',
    'a repeated --output must write the feed to the path that was asked for',
  );

  // Both production callers spell --output relatively after a `cd`
  // (sync-desktop-to-oss.yml:135, desktop-release.yml:721), and there the
  // comma-joined value is a legal filename in the cwd: the run exits 0, writes
  // `desktop-latest.json,desktop-latest.json`, and the upload step checksums a
  // path that holds no feed.
  // 本番の 2 つの呼び出し元はどちらも `cd` の後に --output を相対パスで指定する
  // （sync-desktop-to-oss.yml:135、desktop-release.yml:721）。その場合カンマ連結された値はカレントディレクトリで
  // 正当なファイル名になり、終了コード 0 で `desktop-latest.json,desktop-latest.json` を書き、
  // アップロードステップはフィードの入っていないパスのチェックサムを取ってしまう。
  const relativeDir = path.join(directory, 'relative-output');
  fs.mkdirSync(relativeDir, { recursive: true });
  const duplicatedRelativeOutput = spawnManifest(
    { cwd: relativeDir },
    'desktop-latest.json',
    '--output',
    'desktop-latest.json',
  );
  assert.equal(
    duplicatedRelativeOutput.status,
    0,
    duplicatedRelativeOutput.stderr,
  );
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(relativeDir, 'desktop-latest.json'), 'utf8'),
    ).version,
    '0.1.0',
    'a repeated relative --output must override, not comma-join in the cwd',
  );
  assert.ok(
    !fs.existsSync(
      path.join(relativeDir, 'desktop-latest.json,desktop-latest.json'),
    ),
    'a repeated relative --output must not leave a comma-joined feed behind',
  );

  fs.rmSync(path.join(assets, artifacts[4]));
  fs.rmSync(path.join(assets, `${artifacts[4]}.sig`));
  const missingLeg = runManifest();
  assert.notEqual(missingLeg.status, 0);
  assert.match(
    missingLeg.stderr,
    /Expected one updater artifact for linux-aarch64, found 0/,
  );
  assert.doesNotMatch(
    missingLeg.stdout,
    /::warning::/,
    'a run that refused to publish must not also report a tolerated platform',
  );
  assert.match(
    runManifest('--allow-missing-platform', 'darwin-x86_64').stderr,
    /linux-aarch64, found 0/,
    'the escape hatch is keyed per platform, not a blanket opt-out',
  );
  const tolerant = runManifest('--allow-missing-platform', 'linux-aarch64');
  assert.equal(tolerant.status, 0, tolerant.stderr);
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
    ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64'],
  );
  // A dropped key is otherwise invisible: the run exits 0 and its log is
  // byte-identical to a complete one, so the omission is only discoverable by
  // diffing the published feed against the previous mirror.
  // 警告が無いと、キーの欠落は目に見えない。実行は終了コード 0 で、ログも完全な場合とバイト単位で同じになり、
  // 公開されたフィードを前回のミラーと diff しない限り欠落に気付けない。
  assert.match(
    tolerant.stdout,
    /::warning::no updater artifact for linux-aarch64/,
  );

  // Both spellings of a multi-valued option must mean the same thing: a
  // bash-array caller writes repeated flags, and plain assignment in
  // parseArguments would silently keep only the last one.
  // 複数値オプションは 2 通りの書き方が同じ意味にならなければならない。bash 配列で組み立てる呼び出し元は
  // フラグを繰り返して書くが、parseArguments が単純代入だと黙って最後の 1 つしか残らない。
  fs.rmSync(path.join(assets, artifacts[0]));
  fs.rmSync(path.join(assets, `${artifacts[0]}.sig`));
  for (const spelling of [
    [
      '--allow-missing-platform',
      'linux-aarch64',
      '--allow-missing-platform',
      'darwin-aarch64',
    ],
    ['--allow-missing-platform', 'linux-aarch64,darwin-aarch64'],
  ]) {
    const both = runManifest(...spelling);
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(output, 'utf8')).platforms).sort(),
      ['darwin-x86_64', 'linux-x86_64', 'windows-x86_64'],
    );
  }

  // darwin-aarch64 is tolerated but linux-aarch64 is not, so this run throws
  // and writes no feed. It must not also publish an annotation claiming an
  // incomplete feed went out: GitHub parses workflow commands from stdout, so
  // a warning emitted at selection time turns a red run into a claim that
  // sends oncall looking for a truncated desktop-latest.json that never
  // existed, while the real cause is the other leg named in stderr.
  //
  // 日本語
  // darwin-aarch64 は許容されるが linux-aarch64 は許容されないので、この実行は例外で終わりフィードを書かない。
  // そのとき「不完全なフィードを公開した」という注釈まで出してはならない。GitHub は stdout からワークフローコマンドを
  // 解釈するので、選択時点で警告を出すと、失敗した実行が誤った主張に変わり、本当の原因は stderr に書かれた別の leg
  // なのに、当番担当者が存在しない切り詰められた desktop-latest.json を探し回ることになる。
  const refusedAfterTolerating = runManifest(
    '--allow-missing-platform',
    'darwin-aarch64',
  );
  assert.notEqual(refusedAfterTolerating.status, 0);
  assert.match(
    refusedAfterTolerating.stderr,
    /Expected one updater artifact for linux-aarch64, found 0/,
  );
  assert.doesNotMatch(
    refusedAfterTolerating.stdout,
    /::warning::/,
    'a run that refused to publish must not also report a tolerated platform',
  );

  for (const artifact of [artifacts[0], artifacts[4]]) {
    fs.writeFileSync(path.join(assets, artifact), artifact);
    fs.writeFileSync(
      path.join(assets, `${artifact}.sig`),
      `signature:${artifact}\n`,
    );
  }

  // 【補足】成果物を元に戻した後、署名ファイル（.sig）が欠けていれば失敗することを確認する。
  fs.rmSync(path.join(assets, `${artifacts[3]}.sig`));
  const failure = runManifest();
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /Missing updater signature/);
}

// 【補足】.github/scripts/create-electron-bridge-manifest.mjs（旧 Electron 版の electron-updater 向けフィード
// latest-mac.yml / latest.yml / latest-linux.yml の生成）を実行して検証する。各成果物の SHA-512（base64）・サイズが
// 正しく書かれ、macOS は zip と dmg の 4 つ、Windows と Linux は x64 の 1 つだけを選ぶこと。
// 同じプラットフォームの候補が複数ある、必要な成果物が無い、バージョンが不正、といった場合は失敗すること。
function testElectronBridgeManifest(directory) {
  const assets = path.join(directory, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const artifacts = [
    'Qwen-Code-Desktop-arm64.zip',
    'Qwen-Code-Desktop-x64.zip',
    'Qwen-Code-Desktop-arm64.dmg',
    'Qwen-Code-Desktop-x64.dmg',
  ];
  for (const artifact of artifacts) {
    fs.writeFileSync(path.join(assets, artifact), `contents:${artifact}`);
  }
  artifacts.push(
    'Qwen-Code-Desktop_0.1.0_x64-setup.exe',
    'Qwen-Code-Desktop_0.1.0_amd64.AppImage',
    // Not selected by any platform: the release matrix builds a second Linux
    // AppImage, and the linux manifest must keep picking the x64 one.
    // （どのプラットフォームにも選ばれない成果物。リリースマトリクスは 2 つ目の Linux AppImage を作るが、
    // Linux 用マニフェストは x64 のほうを選び続けなければならない）
    'Qwen-Code-Desktop_0.1.0_aarch64.AppImage',
  );
  for (const artifact of artifacts.slice(4)) {
    fs.writeFileSync(path.join(assets, artifact), `contents:${artifact}`);
  }
  const macOutput = path.join(directory, 'latest-mac.yml');
  for (const [platform, filename, selected] of [
    ['macos', 'latest-mac.yml', artifacts.slice(0, 4)],
    ['windows', 'latest.yml', artifacts.slice(4, 5)],
    ['linux', 'latest-linux.yml', artifacts.slice(5, 6)],
  ]) {
    const output = path.join(directory, filename);
    execFileSync(process.execPath, [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      platform,
      '--version',
      '0.1.0',
      '--output',
      output,
    ]);
    const manifest = fs.readFileSync(output, 'utf8');
    assert.match(manifest, /^version: 0\.1\.0$/m);
    assert.match(
      manifest,
      /^releaseDate: '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'$/m,
    );
    for (const artifact of selected) {
      const contents = fs.readFileSync(path.join(assets, artifact));
      const sha512 = crypto
        .createHash('sha512')
        .update(contents)
        .digest('base64');
      assert.match(
        manifest,
        new RegExp(
          `^  - url: ${artifact.replaceAll('.', '\\.')}\\n    sha512: ${sha512.replaceAll('+', '\\+')}\\n    size: ${contents.length}$`,
          'm',
        ),
      );
      if (artifact === selected[0]) {
        assert.match(
          manifest,
          new RegExp(`^path: ${artifact.replaceAll('.', '\\.')}$`, 'm'),
        );
        assert.match(
          manifest,
          new RegExp(`^sha512: ${sha512.replaceAll('+', '\\+')}$`, 'm'),
        );
      }
    }
    assert.equal(
      (manifest.match(/^ {2}- url:/gm) ?? []).length,
      selected.length,
    );
  }
  const duplicateWindowsArtifact = path.join(
    assets,
    'Qwen-Code-Desktop_0.1.0_arm64-setup.exe',
  );
  fs.writeFileSync(duplicateWindowsArtifact, 'duplicate');
  const ambiguousWindows = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'windows',
      '--version',
      '0.1.0',
      '--output',
      path.join(directory, 'ambiguous-windows.yml'),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(ambiguousWindows.status, 0);
  assert.match(ambiguousWindows.stderr, /found 2/);
  fs.rmSync(duplicateWindowsArtifact);

  fs.rmSync(path.join(assets, artifacts[1]));
  const failure = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1.0',
      '--output',
      macOutput,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /Expected one Electron bridge artifact/);

  const invalidVersion = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1',
      '--output',
      macOutput,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(invalidVersion.status, 0);
  assert.match(invalidVersion.stderr, /Invalid --version/);

  const missingOutput = spawnSync(
    process.execPath,
    [
      electronBridgeScript,
      '--assets',
      assets,
      '--platform',
      'macos',
      '--version',
      '0.1.0',
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(missingOutput.status, 0);
  assert.match(missingOutput.stderr, /Missing --output/);
}

// 【補足】scripts/version.js を検証する。本物の package.json / Cargo.toml / tauri.conf.json を一時ディレクトリに
// コピーし、QWEN_DESKTOP_PACKAGE_DIR でそこを対象にして 1.2.3 を設定し、3 ファイルすべてが更新されることを確認する
// （リポジトリ内の実ファイルは書き換えない）。
function testVersionSynchronization(directory) {
  fs.mkdirSync(path.join(directory, 'src-tauri'), { recursive: true });
  fs.copyFileSync(
    path.join(packageDir, 'package.json'),
    path.join(directory, 'package.json'),
  );
  fs.copyFileSync(
    path.join(packageDir, 'src-tauri', 'Cargo.toml'),
    path.join(directory, 'src-tauri', 'Cargo.toml'),
  );
  fs.copyFileSync(
    path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
    path.join(directory, 'src-tauri', 'tauri.conf.json'),
  );
  execFileSync(process.execPath, [versionScript, '1.2.3'], {
    cwd: directory,
    env: { ...process.env, QWEN_DESKTOP_PACKAGE_DIR: directory },
  });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
      .version,
    '1.2.3',
  );
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(directory, 'src-tauri', 'tauri.conf.json'),
        'utf8',
      ),
    ).version,
    '1.2.3',
  );
  assert.match(
    fs.readFileSync(path.join(directory, 'src-tauri', 'Cargo.toml'), 'utf8'),
    /^version = "1\.2\.3"$/m,
  );
}

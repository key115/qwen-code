// 【補足】このファイルの役割: Live Host（Electron 製の macOS ネイティブアプリ）のビルドスクリプト（`npm run build`）。手順:
// 1. dist/ を作り直す
// 2. clang++ で Objective-C++ のネイティブアドオン src/native/appshot.mm を arm64 + x86_64 のユニバーサルバイナリ
//    dist/native/qwen-live-appshot.node にビルドする（画面キャプチャ等の Appshot 機能。src/main/native-appshot.ts が読み込む）
// 3. esbuild でメインプロセス（src/main/index.ts → dist/main.cjs）とプリロード（src/preload/index.ts → dist/preload.cjs）をバンドル
// 4. Vite でレンダラー（src/renderer/*.html → dist/renderer）をビルドし、サブエージェント用プリロードもバンドル
// 5. LICENSE とアイコンを dist/ にコピー
// 生成物は electron-builder.yml の files / extraResources でアプリに同梱される。
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';

const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(appDir, 'dist');
// 【補足】ワークスペースパッケージ qwen-live の型・i18n メッセージを、ビルド済み dist ではなくソースの .ts から直接バンドルするための別名。
// vite.config.ts にも同じ別名がある。
const liveTextAlias = {
  '@qwen-code/qwen-live/subagents': join(
    appDir,
    '../qwen-live/src/subagents/types.ts',
  ),
  '@qwen-code/qwen-live/i18n': join(
    appDir,
    '../qwen-live/src/i18n/messages.ts',
  ),
};
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// 【補足】ネイティブアドオンのビルドには Node の C ヘッダー（node_api.h）が必要。環境変数 NODE_INCLUDE_DIR →
// 実行中の node の隣の include/node → Homebrew → /usr/local の順に探し、macOS 以外や見つからない場合はビルドを止める。
const nodeIncludeCandidates = [
  process.env['NODE_INCLUDE_DIR'],
  join(dirname(dirname(realpathSync(process.execPath))), 'include', 'node'),
  '/opt/homebrew/include/node',
  '/usr/local/include/node',
].filter(Boolean);
const nodeInclude = nodeIncludeCandidates.find((candidate) =>
  existsSync(join(candidate, 'node_api.h')),
);
if (process.platform !== 'darwin' || !nodeInclude) {
  throw new Error(
    'Building Qwen Live Host Appshot requires macOS Node headers.',
  );
}
const nativeDirectory = join(distDir, 'native');
mkdirSync(nativeDirectory, { recursive: true });
const clang = execFileSync('/usr/bin/xcrun', ['--find', 'clang++'], {
  encoding: 'utf8',
}).trim();
const macosSdk = execFileSync('/usr/bin/xcrun', ['--show-sdk-path'], {
  encoding: 'utf8',
}).trim();
// 【補足】-bundle -undefined dynamic_lookup は Node アドオン（.node）として読み込まれる共有バンドルを作る指定。
// Node API のシンボルは読み込み時に Electron 側から解決される。ScreenCaptureKit などのフレームワークをリンクする。
execFileSync(
  clang,
  [
    '-std=c++20',
    '-fobjc-arc',
    '-fblocks',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-mmacosx-version-min=12.0',
    '-isysroot',
    macosSdk,
    '-arch',
    'arm64',
    '-arch',
    'x86_64',
    '-I',
    nodeInclude,
    join(appDir, 'src', 'native', 'appshot.mm'),
    '-framework',
    'AppKit',
    '-framework',
    'ApplicationServices',
    '-framework',
    'ColorSync',
    '-framework',
    'ImageIO',
    '-framework',
    'ScreenCaptureKit',
    '-o',
    join(nativeDirectory, 'qwen-live-appshot.node'),
  ],
  { stdio: 'inherit' },
);

// 【補足】electron は実行時に Electron 自身が提供するので external（バンドルしない）にする。出力は CommonJS（format: 'cjs'）。
await esbuild({
  entryPoints: [join(appDir, 'src', 'main', 'index.ts')],
  alias: liveTextAlias,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: join(distDir, 'main.cjs'),
  external: ['electron'],
  sourcemap: true,
});

await esbuild({
  entryPoints: [join(appDir, 'src', 'preload', 'index.ts')],
  alias: liveTextAlias,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: join(distDir, 'preload.cjs'),
  external: ['electron'],
  sourcemap: true,
});

await viteBuild({ configFile: join(appDir, 'vite.config.ts') });
await esbuild({
  entryPoints: [join(appDir, 'src', 'preload', 'subagents.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: join(distDir, 'subagents-preload.cjs'),
  external: ['electron'],
  sourcemap: true,
});

const license = join(appDir, '..', '..', 'LICENSE');
cpSync(license, join(distDir, 'LICENSE'));
cpSync(join(appDir, 'resources', 'icon.icns'), join(distDir, 'icon.icns'));
cpSync(join(appDir, 'resources', 'icon.png'), join(distDir, 'icon.png'));

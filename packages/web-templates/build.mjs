import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

// 【補足】このファイルの役割: @qwen-code/web-templates パッケージのビルド入口（package.json の build から実行）。
// src/insight/build.mjs と src/export-html/build.mjs をそれぞれ子プロセス（node）として並列実行し、
// src/generated/ に「HTML/JS/CSS を文字列として埋め込んだ TS モジュール」を生成させる。
// 生成物は src/index.ts から再エクスポートされ、CLI（packages/cli）が利用する。

const assetsDir = join(dirname(fileURLToPath(import.meta.url)), 'src');

await mkdir(join(assetsDir, 'generated'), { recursive: true });

const assetBuilds = [
  {
    name: 'insight',
    assetPath: join(assetsDir, 'insight'),
    buildPath: join(assetsDir, 'insight', 'build.mjs'),
  },
  {
    name: 'export-html',
    assetPath: join(assetsDir, 'export-html'),
    buildPath: join(assetsDir, 'export-html', 'build.mjs'),
  },
];

// 【補足】子プロセスを起動し、終了コード 0 なら resolve、それ以外や起動失敗なら reject する
// Promise を返す。stdio: 'inherit' で子の出力をそのまま親のコンソールに流す。
const runCommand = ({ command, args, cwd, label }) =>
  new Promise((resolve, reject) => {
    const useShell = process.platform === 'win32';
    // On Windows, quote the command path to handle spaces (e.g., "C:\Program Files\nodejs\node.exe")
    // Windows ではパスに空白が含まれる場合に備えてコマンドパスを引用符で囲む（例: "C:\Program Files\nodejs\node.exe"）。
    const quotedCommand = useShell ? `"${command}"` : command;

    const child = spawn(quotedCommand, args, {
      cwd,
      stdio: 'inherit',
      shell: useShell,
    });

    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${label} failed for ${cwd}.`));
      }
    });
  });

const runBuild = async (asset) => {
  await runCommand({
    command: process.execPath,
    args: [asset.buildPath],
    cwd: asset.assetPath,
    label: `Node build`,
  });
};

// 【補足】process.execPath は今動いている node 実行ファイルのパス。各アセットの build.mjs を
// そのディレクトリを cwd として実行する。Promise.all で並列実行し、1 つでも失敗すれば全体が失敗する。
console.log('Building web-templates...');
await Promise.all(assetBuilds.map((asset) => runBuild(asset)));
console.log('Successfully built all web-templates.');

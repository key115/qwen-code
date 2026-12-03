// 【補足】このファイルの役割: electron-builder が release/ に作った arm64 / x64 の zip から、
// リリース用マニフェスト Qwen-Live-Host-manifest.json を生成する（package.json の dist:mac:no-publish の最後に実行）。
// マニフェストにはバージョン、プロトコルバージョン、バンドル ID、各アーキテクチャの zip のサイズと SHA-256 を入れる。
// 利用側: packages/qwen-live/src/host/live-host-installer.ts（および packages/cli/src/serve/live/live-host-installer.ts）が
// ダウンロードしたマニフェストを検証し、protocolVersion の一致と zip のサイズ・ハッシュを確認してからインストールする。
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const releaseDirectory = join(appDirectory, 'release');
const packageJson = JSON.parse(
  readFileSync(join(appDirectory, 'package.json'), 'utf8'),
);
// 【補足】プロトコルバージョンは src/shared/protocol.ts の LIVE_PROTOCOL_VERSION 定数を正規表現で読み取る
// （TypeScript を import せずに済ませるため【推測】）。見つからなければ壊れたマニフェストを作らないよう中断する。
const protocolSource = readFileSync(
  join(appDirectory, 'src', 'shared', 'protocol.ts'),
  'utf8',
);
const protocolMatch = protocolSource.match(
  /export const LIVE_PROTOCOL_VERSION = (\d+);/,
);
if (!protocolMatch) {
  throw new Error('Unable to resolve the Live Host protocol version.');
}

// 【補足】指定アーキテクチャの zip のファイル名・サイズ・SHA-256（16 進）を返す。
function asset(architecture) {
  const name = `Qwen-Live-Host-${architecture}.zip`;
  const filePath = join(releaseDirectory, name);
  const bytes = readFileSync(filePath);
  return {
    name,
    size: statSync(filePath).size,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

const manifest = {
  schemaVersion: 1,
  version: packageJson.version,
  protocolVersion: Number(protocolMatch[1]),
  bundleId: 'com.alibaba.qwen-code.live-host',
  assets: {
    arm64: asset('arm64'),
    x64: asset('x64'),
  },
};

writeFileSync(
  join(releaseDirectory, 'Qwen-Live-Host-manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

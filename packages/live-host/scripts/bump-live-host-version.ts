// 【補足】このファイルの役割: Live Host の package.json の version を指定したバージョンに書き換えるスクリプト。
// `npm run bump-version -- <version>` で tsx から実行され、.github/workflows/live-host-release.yml の
// リリースジョブが使う。先頭の "v" は取り除き、semver として不正な値やビルドメタデータ（"+..."）付きは拒否する。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { valid } from 'semver';

const packagePath = join(import.meta.dirname, '..', 'package.json');
const input = process.argv[2];

if (!input || process.argv.length !== 3) {
  console.error('Usage: npm run bump-version -- <version>');
  process.exit(1);
}

try {
  const candidate = input.startsWith('v') ? input.slice(1) : input;
  const version = valid(candidate);
  if (!version || candidate.includes('+')) {
    throw new Error(`Invalid Live Host release version "${input}".`);
  }
  // 【補足】`as { version?: unknown }` は型アサーション（Java のキャストに近いが実行時の検査はしない）。
  // unknown にしておき、直後の typeof で string か確認してから使う。
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as {
    version?: unknown;
  };
  const currentVersion = packageJson.version;
  if (typeof currentVersion !== 'string') {
    throw new Error('Live Host package does not define a version.');
  }
  // 【補足】同じバージョンなら書き込まない（ファイルの差分を出さない）。書き込みは 2 スペースインデント + 末尾改行。
  if (currentVersion !== version) {
    packageJson.version = version;
    writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  }
  console.log(`Live Host version: ${currentVersion} -> ${version}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

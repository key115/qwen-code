/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { parse } from 'semver';
import type { ReleasePolicy } from '../nativeInstallationService.js';
import { detectMusl } from '../install/systemInfo.js';
import {
  fetchManifest,
  fetchVersionManifest,
  pickFile,
} from '../update/manifest.js';
import type { ManifestFile, ManifestJSON } from '../update/updateTypes.js';

// 【補足】このファイルの役割: Qwen 製品の ReleasePolicy（nativeInstallationService.ts の
// インターフェース）を実装し、どのバージョン・どの実行ファイルを導入するかを決める。
// - 呼び出し元: qwen/operations.ts の service()（createQwenReleasePolicy）、check()/update()
//   （latestQwenRelease）、各所のバージョン検証（qwenVersion）。
// - マニフェストの取得とプラットフォーム別ファイルの選択は update/manifest.ts を使う。
// - マニフェストの内容は外部から来るデータなので、版の形式・runtime・SHA256・URL を厳しく検証する。

// 【補足】バージョン文字列を検証して正規化する。先頭の "v" は外し、semver として
// 解釈した結果と完全に一致しない文字列（例: "1.2"、"01.2.3"）は例外にする。
export function qwenVersion(version: string): string {
  if (typeof version !== 'string') throw new Error('Invalid Qwen version.');
  const normalized = version.replace(/^v/, '');
  const parsed = parse(normalized);
  if (!parsed) throw new Error('Invalid Qwen version.');
  const canonical = parsed.build.length
    ? `${parsed.version}+${parsed.build.join('.')}`
    : parsed.version;
  if (canonical !== normalized) throw new Error('Invalid Qwen version.');
  return normalized;
}

// 【補足】マニフェストから現在のプラットフォーム向けの実行ファイルを選び、検証して返す。
// Linux は os/arch の完全一致で選び（musl 環境なら "x64-musl" など）、それ以外は pickFile() に任せる。
// runtime が 'bun' 以外、SHA256 が 64 桁の 16 進数でない、URL に認証情報がある、
// localhost 以外への平文 HTTP、のいずれかなら例外にする。
function artifact(manifest: ManifestJSON): ManifestFile {
  qwenVersion(manifest.latest);
  // Bun 1.4 ships one x64 runtime per libc, including support for older CPUs.
  // Bun 1.4 は libc ごとに x64 ランタイムを 1 つ提供し、旧 CPU にも対応する。
  const { platform, arch } = process;
  const linuxArch = platform === 'linux' && detectMusl() ? `${arch}-musl` : arch;
  const file =
    platform === 'linux'
      ? manifest.files.find(
          (file) => file.os === 'linux' && file.arch === linuxArch,
        )
      : pickFile(manifest.files);
  if (!file)
    throw new Error('This release has no Qwen binary for this platform.');
  const url = new URL(file.url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    file.runtime !== 'bun' ||
    !/^[a-fA-F0-9]{64}$/.test(file.sha256) ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
  )
    throw new Error('Invalid Qwen binary release metadata.');
  return file;
}

// 【補足】最新版のマニフェストを取得し、版と実行ファイル情報が妥当であることを確かめてから返す。
export async function latestQwenRelease(
  baseURL: string,
): Promise<ManifestJSON> {
  const manifest = await fetchManifest(baseURL);
  qwenVersion(manifest.latest);
  artifact(manifest);
  return manifest;
}

/** Selection only. Native execution remains entirely in NativeInstallationService. */
// ここでは選択だけを行う。ネイティブの処理はすべて NativeInstallationService が実行する。
export function createQwenReleasePolicy(options: {
  baseURL: string;
  version?: string;
  force?: boolean;
}): ReleasePolicy {
  const requested = options.version ? qwenVersion(options.version) : undefined;
  return {
    allows(version) {
      try {
        return qwenVersion(version) === version;
      } catch {
        return false;
      }
    },
    // 【補足】rollback では直前の更新記録の fromVersion（なければ --to の版）を対象にする。
    // 記録を使う場合は、1.x 系であること・戻り先が現在より古いこと・nightly かどうかの
    // リリースチャネルが同じであることを確認する。
    // install / update では指定版のマニフェスト（なければ最新版）を取得して成果物を確定する。
    // --force のときは reuseLocal を false にし、ローカルの同じ版を使わず再ダウンロードさせる。
    async resolve(operation, previousUpdate) {
      if (operation === 'rollback') {
        const target = previousUpdate?.fromVersion ?? requested;
        if (!target)
          throw new Error('Specify a rollback version with --to.');
        if (previousUpdate) {
          const previous = parse(target);
          const current = parse(previousUpdate.toVersion);
          if (
            !previous ||
            !current ||
            previous.major !== 1 ||
            current.major !== 1 ||
            previous.compare(current) >= 0 ||
            (previous.prerelease[0] === 'nightly') !==
              (current.prerelease[0] === 'nightly')
          )
            throw new Error(
              'No previous local Qwen 1.x version in this release channel. Specify a version with --to.',
            );
        }
        // No manifest/network access until the service finds the local version missing.
        // ローカルにその版がないとサービスが判断するまでは、マニフェスト取得やネットワークアクセスを行わない。
        return {
          version: target,
          reuseLocal: true,
          getArtifact: async () =>
            artifact(await fetchVersionManifest(options.baseURL, target)),
        };
      }
      const manifest = requested
        ? await fetchVersionManifest(options.baseURL, requested)
        : await latestQwenRelease(options.baseURL);
      const file = artifact(manifest);
      return {
        version: qwenVersion(manifest.latest),
        reuseLocal: !options.force,
        getArtifact: async () => file,
      };
    },
  };
}

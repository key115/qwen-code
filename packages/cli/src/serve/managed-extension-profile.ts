/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の boot 文書に含まれる拡張機能実行の設定（managedExtensions）を
// 検証して型付きの設定オブジェクトにする。設定のモードは、ランタイムの能力ダイジェスト（capabilityDigest =
// ランタイムが何をサポートするかを表す文字列の SHA-256）と必ず対応していなければならない。
// 呼び出し元: managed-context-envelope.ts の boot 文書解析（parseManagedExtensionRuntimeConfiguration）。
// 能力ダイジェスト定数は hosted-workspace-broker.ts / hosted-extension-session.ts /
// managed-workspace-activation.ts でも、ブローカーの能力判定に参照される。
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ManagedExtensionProcessMode } from './managed-extension-process.js';

// 【補足】enabled は常に true（設定が存在する = 有効、を型で表す。`true` リテラル型）。
// mode はプロセス管理方式（managed-extension-process.ts 参照）、cacheDirectory は拡張機能パッケージの
// キャッシュ先、cgroupRoot は linux-cgroup モードで委譲された cgroup のルート。
export interface ManagedExtensionRuntimeConfiguration {
  readonly enabled: true;
  readonly mode: ManagedExtensionProcessMode;
  readonly cacheDirectory: string;
  readonly cgroupRoot?: string;
}

// 【補足】能力ダイジェスト: Linux のプロセスツリー管理版と、macOS 開発者向けプロセスグループ版の 2 種類。
export const MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-extension-execution/1;linux-process-tree/1').digest('hex')}`;
export const MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-extension-execution/1;darwin-developer-process-group/1').digest('hex')}`;

// 【補足】検証内容:
//   1. オブジェクトのキー集合が {cacheDirectory, enabled, mode} か、それに cgroupRoot を加えたもの
//   2. enabled === true、cacheDirectory は NUL を含まない絶対パス
//   3. mode と capabilityDigest の組が一致（linux-cgroup ⇔ Linux 用、developer-process-group ⇔ 開発者用）
//   4. linux-cgroup なら cgroupRoot（絶対パス）が必須、developer なら cgroupRoot を持ってはいけない
// 検証済みの値だけで新しいオブジェクトを作り、Object.freeze して返す。
export function parseManagedExtensionRuntimeConfiguration(
  value: unknown,
  capabilityDigest: string,
): ManagedExtensionRuntimeConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Managed extension profile.');
  const config = value as Record<string, unknown>;
  if (
    ![
      'cacheDirectory,enabled,mode',
      'cacheDirectory,cgroupRoot,enabled,mode',
    ].includes(Object.keys(config).sort().join(',')) ||
    config['enabled'] !== true ||
    typeof config['cacheDirectory'] !== 'string' ||
    !path.isAbsolute(config['cacheDirectory']) ||
    config['cacheDirectory'].includes('\0') ||
    !(
      (config['mode'] === 'linux-cgroup' &&
        capabilityDigest === MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST) ||
      (config['mode'] === 'developer-process-group' &&
        capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST)
    )
  )
    throw new Error(
      'Managed extension profile conflicts with its capability digest.',
    );
  if (
    config['mode'] === 'linux-cgroup' &&
    (typeof config['cgroupRoot'] !== 'string' ||
      !path.isAbsolute(config['cgroupRoot']))
  )
    throw new Error(
      'Managed Linux extensions require a delegated cgroup root.',
    );
  if (
    config['mode'] === 'developer-process-group' &&
    config['cgroupRoot'] !== undefined
  )
    throw new Error('Developer process groups do not use cgroups.');
  return Object.freeze({
    enabled: true,
    mode: config['mode'],
    cacheDirectory: config['cacheDirectory'],
    ...(typeof config['cgroupRoot'] === 'string'
      ? { cgroupRoot: config['cgroupRoot'] }
      : {}),
  });
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants } from 'node:fs';
import { access, lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  parseManagedContextBoot,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { publisherFields } from './managed-shell-publisher.js';
import { realpathDeepestExisting } from './managed-runtime-tool-executor.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isWorkspaceToolCapability,
} from './managed-workspace-activation.js';

// 【補足】このファイルの役割: 外部ストレージ（external）またはサンドボックス所有の一時ストレージ（ephemeral）を
// ワークスペースとして使うマネージドワーカーの起動情報（boot）を検証し、ストレージを有効化する。
// - readManagedExternalBoot(): boot JSON とストレージ記述を検証し、登録ジャーナル（registration.json）と突き合わせる。
// - activateManagedExternalStorage(): 検証済み boot のマウントルートを作成・権限確認する。
// 呼び出し元: packages/cli/src/serve/managed-runtime-attestation-worker.ts。
// セキュリティ上の要点: 所有者 uid・パーミッション（0700/0600）・シンボリックリンク不使用・正規化パスを厳格に検査し、
// 失敗理由は外部に出さず一律 INVALID にする。

// 【補足】directories は「検証に合格した boot オブジェクト → そのジャーナルディレクトリ」の対応表。
// WeakMap のキーはオブジェクトの同一性なので、readManagedExternalBoot() が返した凍結済みオブジェクト以外
// （手で組み立てた boot）は activateManagedExternalStorage() で必ず拒否される。検証済みの印として機能する。
const INVALID = 'Managed Runtime external storage admission failed.';
const directories = new WeakMap<ManagedExternalContextBoot, string>();
const identifier = /^[A-Za-z0-9._-]{1,128}$/;
// Boot-envelope identity (provisionRequestId, runtimeIncarnation) follows the
// wider managed identifier rule, colons included.
// boot エンベロープの識別子（provisionRequestId, runtimeIncarnation）は、コロンも含むより広い
// マネージド識別子の規則に従う。
const bootIdentifier = /^[A-Za-z0-9._:-]{1,128}$/;

// 【補足】ストレージ記述のユニオン型（判別子 kind で 2 種類を区別する。Java の sealed interface に近い）。
// - 'external': 外部プロバイダーが登録した永続ストレージ。physicalKey / aliasPath を登録ジャーナルと照合する。
// - 'ephemeral': サンドボックス所有のストレージ。boot 文書自体の値と照合する。
export type ManagedExternalStorage =
  | {
      readonly kind: 'external';
      readonly physicalKey: string;
      readonly aliasPath: string;
      readonly mountRoot: string;
      readonly registrationRevision: number;
    }
  | {
      // Sandbox-owned storage: the registration lives in the trusted boot
      // envelope itself, so there is no physicalKey/aliasPath journal to
      // cross-check. Identity is fenced against the boot document instead.
      // サンドボックス所有のストレージ: 登録情報は信頼済みの boot エンベロープ自体の中にあるので、
      // 照合すべき physicalKey/aliasPath のジャーナルが存在しない。代わりに boot 文書と照合して身元を囲い込む（fence）。
      readonly kind: 'ephemeral';
      readonly workspaceId: string;
      readonly mountRoot: string;
      readonly registrationRevision: number;
      readonly provisionRequestId: string;
      readonly runtimeIncarnation: string;
    };

export interface ManagedExternalContextBoot extends ManagedContextBoot {
  readonly storage: ManagedExternalStorage;
}

// 【補足】正規化済みの絶対パスかを判定する型ガード（戻り値型 `value is string` により、true の分岐では
// value が string として扱われる。Java の instanceof 後のキャストを自動で行うイメージ）。
// '/' 単体・'.'/'..'・正規化で変わるパス（// や末尾 / 等）・許可外の文字を含む要素は不可。
function canonicalPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 2048 &&
    value.startsWith('/') &&
    value !== '/' &&
    path.posix.normalize(value) === value &&
    value
      .slice(1)
      .split('/')
      .every((part) => identifier.test(part) && part !== '.' && part !== '..')
  );
}

// 【補足】ストレージ記述を検証して凍結（Object.freeze）したオブジェクトを返す。kind が 'ephemeral' なら
// parseEphemeralStorage() へ、それ以外は 'external' としてキー集合の完全一致と各値の形式を検査する。
function parseStorage(value: unknown): ManagedExternalStorage {
  if (
    value &&
    typeof value === 'object' &&
    (value as Record<string, unknown>)['kind'] === 'ephemeral'
  ) {
    return parseEphemeralStorage(value);
  }
  const storage = publisherFields(value, [
    'kind',
    'physicalKey',
    'aliasPath',
    'mountRoot',
    'registrationRevision',
  ]);
  if (
    storage['kind'] !== 'external' ||
    typeof storage['physicalKey'] !== 'string' ||
    !identifier.test(storage['physicalKey']) ||
    !canonicalPath(storage['aliasPath']) ||
    !canonicalPath(storage['mountRoot']) ||
    !Number.isSafeInteger(storage['registrationRevision']) ||
    (storage['registrationRevision'] as number) < 1
  )
    throw new Error(INVALID);
  return Object.freeze(storage) as unknown as ManagedExternalStorage;
}

function parseEphemeralStorage(value: unknown): ManagedExternalStorage {
  const storage = publisherFields(value, [
    'kind',
    'workspaceId',
    'mountRoot',
    'registrationRevision',
    'provisionRequestId',
    'runtimeIncarnation',
  ]);
  if (
    typeof storage['workspaceId'] !== 'string' ||
    !identifier.test(storage['workspaceId']) ||
    !canonicalPath(storage['mountRoot']) ||
    !Number.isSafeInteger(storage['registrationRevision']) ||
    (storage['registrationRevision'] as number) < 1 ||
    typeof storage['provisionRequestId'] !== 'string' ||
    !bootIdentifier.test(storage['provisionRequestId']) ||
    typeof storage['runtimeIncarnation'] !== 'string' ||
    !bootIdentifier.test(storage['runtimeIncarnation'])
  )
    throw new Error(INVALID);
  return Object.freeze(storage) as unknown as ManagedExternalStorage;
}

// 【補足】ディレクトリが「自プロセスと同じ uid 所有・パーミッション 0700・シンボリックリンクでない・
// realpath が自身と一致（途中にリンクを含まない）」であることを確認する。他ユーザーや
// リンク差し替えによる乗っ取りを防ぐための検査。
async function privateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700 ||
    (await realpath(directory)) !== directory
  )
    throw new Error(INVALID);
}

// 【補足】boot（value）を検証し、検証済みの凍結オブジェクトを返す。手順:
// 1. storage を分離し、残りを通常の boot として parseManagedContextBoot() で検証。
// 2. 分離レベル（session/workspace）、マウントルートの一致、ワークスペースツール能力（capability）を確認。
// 3. 外部シェル能力なら session 分離かつ 'external' ストレージに限定。
// 4. boot ファイルのディレクトリがマウントルートの外にあり、private（0700 等）であることを確認。
// 5. 'ephemeral' は boot 内の値と照合して終了。'external' は同じディレクトリの registration.json を
//    O_NOFOLLOW（リンク不可）で開き、所有者・0600・ハードリンク数 1・16 KiB 以下・厳格な UTF-8 を確認し、
//    providerId の形式と physicalKey/aliasPath/mountRoot/registrationRevision の一致を確認する。
// 呼び出し元: managed-runtime-attestation-worker.ts（bootPath はその boot ファイルのパス）。
/** The adapter supplies this private sibling file from its registration journal. （アダプターは、この非公開の兄弟ファイルを自身の登録ジャーナルから供給する） */
export async function readManagedExternalBoot(
  value: unknown,
  bootPath: string,
): Promise<ManagedExternalContextBoot> {
  try {
    const object = value as Record<string, unknown>;
    const { storage: rawStorage, ...context } = object;
    const boot = parseManagedContextBoot(context);
    const storage = parseStorage(rawStorage);
    // A resident external Workspace is shared across Sessions, so its boot is
    // workspace-isolated; a single-Session external boot stays session-isolated.
    // Both are admitted on this external boot path only — plain v1 boots keep
    // the session requirement in the worker. The substitution fences below
    // (mount root, capability digest, registration identity) are unchanged.
    //
    // 日本語
    // 常駐する外部ワークスペースは複数セッションで共有されるため、その boot はワークスペース分離（workspace-isolated）
    // になる。単一セッションの外部 boot はセッション分離のままである。どちらもこの外部 boot の経路でのみ受け入れる
    // （通常の v1 boot ではワーカー側でセッション分離の要件が維持される）。下記の差し替え防止の囲い込み
    // （マウントルート、能力ダイジェスト、登録 ID）は変わらない。
    if (
      (boot.isolationClass !== 'session' &&
        boot.isolationClass !== 'workspace') ||
      boot.mountRoot !== storage.mountRoot ||
      !isWorkspaceToolCapability(boot.capabilityDigest)
    )
      throw new Error(INVALID);
    // The external Shell lane drains one worker's foreground captures before
    // its storage may be released, so it is session-isolated over durable
    // registered storage: neither a shared worker nor a sandbox-owned
    // directory can produce that proof.
    // 外部シェルの経路は、ストレージを解放してよくなる前に 1 つのワーカーのフォアグラウンドのキャプチャを
    // 読み切る（drain）必要がある。そのため、登録済みの永続ストレージ上でのセッション分離でなければならない。
    // 共有ワーカーでもサンドボックス所有のディレクトリでも、その証明は作れない。
    if (
      boot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST &&
      (boot.isolationClass !== 'session' || storage.kind !== 'external')
    )
      throw new Error(INVALID);
    const directory = path.dirname(bootPath);
    if (
      directory === boot.mountRoot ||
      directory.startsWith(boot.mountRoot + '/')
    )
      throw new Error(INVALID);
    await privateDirectory(directory);
    if (storage.kind === 'ephemeral') {
      // Sandbox-owned storage carries no adapter journal: its identity is
      // the trusted boot envelope itself, so fence the storage member
      // against the boot's workspace, provision request and incarnation
      // instead of the registration.json cross-check below.
      // サンドボックス所有のストレージにはアダプターのジャーナルが無い。その身元は信頼済み boot エンベロープ
      // 自体なので、下の registration.json との照合の代わりに、ストレージ側の値を boot のワークスペース・
      // プロビジョン要求・世代（incarnation）と照合して囲い込む。
      if (
        storage.workspaceId !== boot.workspaceId ||
        storage.provisionRequestId !== boot.provisionRequestId ||
        storage.runtimeIncarnation !== boot.runtimeIncarnation
      )
        throw new Error(INVALID);
      const admittedEphemeral = Object.freeze({ ...boot, storage });
      directories.set(admittedEphemeral, directory);
      return admittedEphemeral;
    }
    const handle = await open(
      path.join(directory, 'registration.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o7777) !== 0o600 ||
        stat.size > 16 * 1024
      )
        throw new Error(INVALID);
      const bytes = Buffer.alloc(16 * 1024 + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 16 * 1024) throw new Error(INVALID);
      const registration = publisherFields(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            bytes.subarray(0, bytesRead),
          ),
        ),
        [
          'providerId',
          'physicalKey',
          'aliasPath',
          'mountRoot',
          'registrationRevision',
        ],
      );
      // Corresponds to the registration DTO's identity + alias. Provider identity
      // is supplied by the adapter's trusted journal, never inferred from a sandbox.
      // 登録 DTO の識別情報 + エイリアスに対応する。プロバイダー ID はアダプターの信頼済みジャーナルから
      // 供給されるもので、サンドボックスから推測することは決してない。
      if (
        typeof registration['providerId'] !== 'string' ||
        !identifier.test(registration['providerId']) ||
        ['physicalKey', 'aliasPath', 'mountRoot', 'registrationRevision'].some(
          (key) =>
            registration[key] !==
            (storage as unknown as Record<string, unknown>)[key],
        )
      )
        throw new Error(INVALID);
    } finally {
      await handle.close();
    }
    const admitted = Object.freeze({ ...boot, storage });
    directories.set(admitted, directory);
    return admitted;
  } catch {
    throw new Error(INVALID);
  }
}

// 【補足】readManagedExternalBoot() が返した boot に対してのみ動作し（WeakMap で照合）、
// マウントルートを 0700 で作成して private かつ読み書き実行可能であることを確認する。
// Windows は非対応。マウントルートの既存部分の realpath が自身と一致しない（途中がリンク）場合も拒否。
// 戻り値の verify は、後で何度でも同じ検査をやり直すための関数で、attestation-worker が
// ManagedContextMount に渡して再検証に使う。directory は公開用一時ディレクトリの親にも使われる。
export async function activateManagedExternalStorage(
  boot: ManagedExternalContextBoot,
): Promise<{
  directory: string;
  verify: () => Promise<void>;
}> {
  try {
    const directory = directories.get(boot);
    if (
      !directory ||
      process.platform === 'win32' ||
      (await realpathDeepestExisting(boot.mountRoot)) !== boot.mountRoot
    )
      throw new Error(INVALID);
    await mkdir(boot.mountRoot, { recursive: true, mode: 0o700 });
    const verify = async () => {
      await privateDirectory(boot.mountRoot);
      await access(
        boot.mountRoot,
        constants.R_OK | constants.W_OK | constants.X_OK,
      );
    };
    await verify();
    return { directory, verify };
  } catch {
    throw new Error(INVALID);
  }
}

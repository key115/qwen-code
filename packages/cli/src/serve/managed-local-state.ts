/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:net';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';

// 【補足】このファイルの役割: マネージドローカルサーブのデータディレクトリ（既定 ~/.qwen/managed-local）を開き、
// 排他ロックを取り、永続状態 state.json（ポート番号・各種トークン/鍵）を読み込むか初回生成する。
// 呼び出し元: packages/cli/src/serve/managed-local-serve.ts の runManagedLocalServe()（openManagedLocalState()）。
// state.json はデータベース等と一緒に保管すべきもので、片方だけ失うと復旧できないため厳格に検査する。

// 【補足】永続状態の各項目:
// - installationId: インストールごとの UUID（テナント ID `local-<id>` に使う）。
// - publicToken: WebShell（フロントドア）にアクセスするためのトークン。
// - signingKey: Java サーバーへの署名付きリクエスト用の鍵。harnessToken / brokerToken: 内部サービス間の認証トークン。
// - writerBindingKey / runtimeCredentialKey: セッションストア・ランタイム資格情報用の鍵。
// - capabilityDigest: Harness の能力ダイジェスト（起動確認で照合する）。javaPort / harnessPort: 内部サービスのポート。
export interface ManagedLocalState {
  schemaVersion: 1;
  installationId: string;
  publicToken: string;
  signingKey: string;
  harnessToken: string;
  brokerToken: string;
  writerBindingKey: string;
  runtimeCredentialKey: string;
  capabilityDigest: string;
  javaPort: number;
  harnessPort: number;
}

const HEX_SECRETS = [
  'publicToken',
  'signingKey',
  'harnessToken',
  'brokerToken',
  'writerBindingKey',
] as const;

// 【補足】state.json の内容を検証する。UUID v4 形式、64 桁 hex の秘密値、base64 の 32 バイト鍵、
// `sha256:` 付きダイジェスト、1〜65535 の互いに異なる 2 つのポート。
// 旧バージョンにあった brokerPort は分割代入で取り除いてから返す（`_` 始まりは未使用変数の慣例）。
export function validateManagedLocalState(value: unknown): ManagedLocalState {
  if (!value || typeof value !== 'object')
    throw new Error('Invalid local state');
  const state = value as Record<string, unknown>;
  if (
    state['schemaVersion'] !== 1 ||
    typeof state['installationId'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      state['installationId'],
    ) ||
    HEX_SECRETS.some(
      (key) =>
        typeof state[key] !== 'string' || !/^[0-9a-f]{64}$/u.test(state[key]),
    ) ||
    typeof state['runtimeCredentialKey'] !== 'string' ||
    !/^[A-Za-z0-9+/]{43}=$/u.test(state['runtimeCredentialKey']) ||
    typeof state['capabilityDigest'] !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/u.test(state['capabilityDigest']) ||
    ['javaPort', 'harnessPort'].some(
      (key) =>
        !Number.isInteger(state[key]) ||
        Number(state[key]) < 1 ||
        Number(state[key]) > 65535,
    ) ||
    new Set([state['javaPort'], state['harnessPort']]).size !== 2
  )
    throw new Error(
      'Invalid local state; restore the original state.json and data together.',
    );
  const { brokerPort: _legacyBrokerPort, ...current } =
    value as ManagedLocalState & { brokerPort?: unknown };
  return current;
}

// 【補足】ポート 0 で一時的に listen して OS に空きポートを割り当てさせ、その番号を得てすぐ閉じる。
// 閉じた後に他のプロセスが同じポートを取る可能性は残る（一般的な手法の限界）。
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Cannot allocate a local service port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

// 【補足】処理の流れ:
// 1. ディレクトリを 0700 で作成し、シンボリックリンクでないことを確認して実パスに解決。
// 2. 実パスから / までの祖先に .git があれば拒否（プロジェクト内に秘密やデータを置かない）。
// 3. 既に中身があるのに state.json が無い場合は拒否（状態を失ったデータを誤って再初期化しない）。
// 4. proper-lockfile で .launcher.lock を取得（retries: 0 なので、他のランチャーが使用中なら即エラー）。
// 5. state.json があれば「通常ファイル・リンクでない・16 KiB 以下・グループ/他者の権限なし」を確認して検証。
//    無ければ空きポート 2 つと乱数の秘密値で新規作成し、一時ファイル（'wx'）→ rename で原子的に書き込む。
// 6. 子ディレクトリ（database, runtime, worker-home, harness, workspaces, legacy, logs）を private で用意。
// 戻り値の release() はロック解放関数で、呼び出し側が終了時に呼ぶ。途中で失敗したらここで解放する。
export async function openManagedLocalState(
  directory = path.join(Storage.getGlobalQwenDir(), 'managed-local'),
): Promise<{
  directory: string;
  state: ManagedLocalState;
  release(): Promise<void>;
}> {
  const requested = path.resolve(directory);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  if ((await lstat(requested)).isSymbolicLink())
    throw new Error('Managed data directory cannot be a symbolic link.');
  const canonical = await realpath(requested);
  for (let ancestor = canonical; ; ancestor = path.dirname(ancestor)) {
    let inGit = false;
    try {
      await access(path.join(ancestor, '.git'));
      inGit = true;
    } catch {
      /* absent */
      // （.git が存在しない）
    }
    if (inGit)
      throw new Error(
        'Managed data must be outside every Git worktree. Use --managed-data-dir outside the project.',
      );
    if (path.dirname(ancestor) === ancestor) break;
  }
  const existing = await readdir(canonical);
  if (
    existing.length &&
    !existing.includes('state.json') &&
    existing.some((entry) => entry !== '.launcher.lock')
  ) {
    throw new Error(
      'Managed data has no state.json; restore the original state and database together.',
    );
  }
  await chmod(canonical, 0o700);
  const release = await lockfile
    .lock(canonical, {
      realpath: true,
      retries: 0,
      stale: 120_000,
      lockfilePath: path.join(canonical, '.launcher.lock'),
    })
    .catch(() => {
      throw new Error(
        'Managed data directory is already in use; stop its launcher before retrying.',
      );
    });
  try {
    const file = path.join(canonical, 'state.json');
    let state: ManagedLocalState;
    const entries = await readdir(canonical);
    if (entries.includes('state.json')) {
      const metadata = await lstat(file);
      if (
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.size > 16 * 1024 ||
        (metadata.mode & 0o077) !== 0
      ) {
        throw new Error(
          'Managed state.json must be a private regular file (mode 0600).',
        );
      }
      state = validateManagedLocalState(
        JSON.parse(await readFile(file, 'utf8')),
      );
    } else {
      if (entries.some((name) => name !== '.launcher.lock')) {
        throw new Error(
          'Managed data has no state.json; restore the original state and database together.',
        );
      }
      const ports = new Set<number>();
      while (ports.size < 2) ports.add(await freePort());
      const [javaPort, harnessPort] = [...ports] as [number, number];
      const secret = () => randomBytes(32).toString('hex');
      state = {
        schemaVersion: 1,
        installationId: randomUUID(),
        publicToken: secret(),
        signingKey: secret(),
        harnessToken: secret(),
        brokerToken: secret(),
        writerBindingKey: secret(),
        runtimeCredentialKey: randomBytes(32).toString('base64'),
        capabilityDigest: `sha256:${secret()}`,
        javaPort,
        harnessPort,
      };
      const temporary = path.join(canonical, `state-${randomUUID()}.tmp`);
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, file);
    }
    for (const child of [
      'database',
      'runtime',
      'worker-home',
      'harness',
      'workspaces',
      'legacy',
      'logs',
    ]) {
      const target = path.join(canonical, child);
      await mkdir(target, { recursive: true, mode: 0o700 });
      const metadata = await lstat(target);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error(`Managed ${child} must be a private directory.`);
      }
      await chmod(target, 0o700);
    }
    return { directory: canonical, state, release };
  } catch (error) {
    await release();
    throw error;
  }
}

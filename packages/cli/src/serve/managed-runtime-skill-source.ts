/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカー上のワークスペースにあるプロジェクトスキル
// （`.qwen/skills/<名前>` / `.agents/skills/<名前>`）を列挙し、改ざん・差し替えを検知しながら
// tar.gz のスナップショットに固めて、制御プレーンへ分割転送するための処理を提供する。
// 3 種類の制御操作（ManagedRuntimeSkillControl）:
//   1. extension-skill-candidates: スキル候補の一覧（名前・説明・内容ダイジェスト・互換性）を返す
//   2. extension-skill-snapshot: 指定スキルをダイジェスト照合のうえアーカイブ化し、preparationId を返す
//   3. extension-skill-archive: 作成済みアーカイブを offset から最大 256 KiB ずつ base64 で返す
// 呼び出し元: managed-extension-runtime.ts の ManagedExtensionRuntime.skillControl()（ここで
// ManagedRuntimeSkillSources を生成し control() に委譲）。スキル元ディレクトリと読み取り許可判定（admits）は
// managed-context-worker.ts の skillSource コールバックが提供する。
// セキュリティ上の要点: シンボリックリンクの拒否、O_NOFOLLOW でのオープン、読み取り前後の stat 比較による
// 差し替え（TOCTOU）検知、秘密ファイル（.env・git 資格情報等）の除外、件数・サイズ上限。

import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Writable } from 'node:stream';
import * as tar from 'tar';
import { SKILL_PROVIDER_CONFIG_DIRS } from '@qwen-code/qwen-code-core/config/storage.js';
import { parseManagedSkillContent } from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_PATH_BYTES,
} from '@qwen-code/qwen-code-core/extension/archive-safety.js';
import { MANAGED_PACKAGE_MAX_ARCHIVE_BYTES } from '@qwen-code/qwen-code-core/extension/managed-package.js';

// 【補足】候補一覧の 1 要素。
// - path: ルートからの相対パス（例: `.qwen/skills/foo`）
// - digest: スキルディレクトリ内容の SHA-256（後で snapshot 要求時に照合する）
// - shadowed: 同名スキルが先に見つかっていて（優先順位の低い側として）隠れるか
// - compatible / error: SKILL.md が不正など取り込めない場合は false とエラーメッセージ
export interface ManagedRuntimeSkillCandidate {
  name: string;
  description: string;
  path: string;
  digest: string;
  shadowed: boolean;
  compatible: boolean;
  error?: string;
}

// 【補足】セッションごとのスキル読み込み元。managed-context-worker.ts の skillSource コールバックが返す。
// - directory: ワークスペースの実ディレクトリ（realpath 済み）
// - admits: そのファイルを読んでよいか（受け入れ停止・マウント変更・プロジェクトスキルのパス許可を確認）
// - origin: スナップショットに埋め込む出所情報（.qwen-managed-skill-origin.json として書かれる）
export interface ManagedRuntimeSkillSource {
  directory: string;
  admits: (file: string) => Promise<boolean>;
  origin?: {
    workspaceId: string;
    workspaceGeneration: string;
    cwdRelative: string;
  };
}

// 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で残りのフィールドが決まり、
// `if (op.kind === ...)` で分岐すると TypeScript が型を自動で絞り込む（Java の sealed interface + instanceof に近い）。
export type ManagedRuntimeSkillControl =
  | { kind: 'extension-skill-candidates'; operationId: string }
  | {
      kind: 'extension-skill-snapshot';
      operationId: string;
      path: string;
      digest: string;
    }
  | {
      kind: 'extension-skill-archive';
      operationId: string;
      preparationId: string;
      offset: number;
    };

// 【補足】作成済みアーカイブ 1 つの管理情報（preparationId をキーに snapshots へ保持）。
// - identity: [path, digest] の JSON。同じ operationId で別内容の要求が来たら衝突として拒否する
// - directory: 一時ディレクトリ（中に skill.tar.gz）
// - sourceDigest: アーカイブファイル自体の SHA-256。受信側が転送結果を検証するため【推測】
// - expiresAt: 作成から 15 分で期限切れ（sweep() で削除）
interface Snapshot {
  sessionId: string;
  operationId: string;
  identity: string;
  directory: string;
  sourceDigest: string;
  byteLength: number;
  expiresAt: number;
}

// 【補足】アーカイブに含めない秘密・内部ファイル名（`.env.*` も scan() で別途除外する）。
const privateNames = new Set([
  '.git',
  '.env',
  '.qwen-extension-settings.json',
  '.qwen-extension-git-credentials.json',
  '.qwen-extension-install.json',
  '.qwen-managed-skill-origin.json',
]);
const UUID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
// 【補足】archive 操作 1 回で返す最大バイト数と、保持するアーカイブ合計の上限（512 MiB）。
const CHUNK_BYTES = 256 * 1024;
const MAX_RETAINED_BYTES = 512 * 1024 * 1024;

// 【補足】エラーコードをメッセージにして投げる。戻り値型 `never` は「決して戻らない」ことを表し、
// 呼び出し後のコードで TypeScript が型の絞り込みを続けられる。
function failed(code: string): never {
  throw new Error(code);
}
// 【補足】file が root 自身またはその配下にあるか（`..` で外に出ない、別ドライブの絶対パスでない）。
function contains(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// 【補足】ディレクトリの要素を最大 limit 件まで読む（超えたら code で失敗）。巨大ディレクトリでの
// メモリ枯渇を防ぎ、結果は名前順に並べてダイジェストを決定的にする。
async function boundedEntries(
  directory: string,
  limit: number,
  code: string,
): Promise<Dirent[]> {
  const entries: Dirent[] = [];
  for await (const entry of await fs.opendir(directory)) {
    if (entries.length >= limit) failed(code);
    entries.push(entry);
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

// 【補足】外部から来た制御操作を厳格に検証する。キー集合が完全一致すること、operationId 等が UUID であること、
// snapshot の path が `.qwen/skills/<名前>` か `.agents/skills/<名前>` の 1 階層だけで `..`/`.`/NUL を含まないこと、
// digest が 64 桁の 16 進数であること、archive の offset が 0 以上アーカイブ上限以下の安全な整数であること。
// structuredClone で複製し、呼び出し元の元オブジェクトへの後からの変更が影響しないようにする。
// 呼び出し元: managed-extension-runtime.ts（制御ルート）と、このクラスの control() の冒頭（二重検証）。
export function parseManagedRuntimeSkillControl(
  value: unknown,
): ManagedRuntimeSkillControl {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    failed('invalid_skill_control');
  const op = value as Record<string, unknown>;
  if (typeof op['operationId'] !== 'string' || !UUID.test(op['operationId']))
    failed('invalid_skill_control');
  if (op['kind'] === 'extension-skill-candidates') {
    if (Object.keys(op).sort().join(',') !== 'kind,operationId')
      failed('invalid_skill_control');
  } else if (op['kind'] === 'extension-skill-snapshot') {
    if (
      Object.keys(op).sort().join(',') !== 'digest,kind,operationId,path' ||
      typeof op['path'] !== 'string' ||
      !/^\.(?:qwen|agents)\/skills\/[^/\\]+$/u.test(op['path']) ||
      op['path'].includes('\0') ||
      op['path'].length > 4096 ||
      op['path'].split('/').some((part) => part === '..' || part === '.') ||
      typeof op['digest'] !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(op['digest'])
    )
      failed('invalid_skill_control');
  } else if (op['kind'] === 'extension-skill-archive') {
    if (
      Object.keys(op).sort().join(',') !==
        'kind,offset,operationId,preparationId' ||
      typeof op['preparationId'] !== 'string' ||
      !UUID.test(op['preparationId']) ||
      !Number.isSafeInteger(op['offset']) ||
      Number(op['offset']) < 0 ||
      Number(op['offset']) > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES
    )
      failed('invalid_skill_control');
  } else failed('invalid_skill_control');
  return structuredClone(op) as ManagedRuntimeSkillControl;
}

// 【補足】スキルのスナップショット作成・転送を管理するクラス（ワーカーごとに 1 つ）。
// - snapshots / retainedBytes: 作成済みアーカイブと合計サイズ
// - preparing / pending: 作成中の件数（同時 2 件まで）と、作成中の「セッション + operationId」キー（重複防止）
// - timer: 60 秒ごとに期限切れアーカイブと孤立した一時ディレクトリを掃除する
export class ManagedRuntimeSkillSources {
  private readonly snapshots = new Map<string, Snapshot>();
  private retainedBytes = 0;
  private preparing = 0;
  private readonly pending = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly cacheDirectory: string,
    private readonly source: (
      sessionId: string,
    ) => Promise<ManagedRuntimeSkillSource>,
  ) {
    this.timer = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, 60_000);
    // 【補足】unref() でこのタイマーだけではプロセスが終了待ちにならないようにする。
    this.timer.unref();
  }

  // 【補足】managed-extension-runtime.ts の closeSkillSnapshots() 経由で、managed-context-worker.ts の
  // 拡張機能ライフサイクルのドレイン（drain、退役前の停止処理）から呼ばれる。
  // 以後の操作を拒否し、保持しているアーカイブをすべて削除する。
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    for (const snapshot of this.snapshots.values())
      await fs.rm(snapshot.directory, { recursive: true, force: true });
    this.snapshots.clear();
    this.retainedBytes = 0;
  }

  // 【補足】掃除処理: (1) 期限切れスナップショットを削除 (2) キャッシュディレクトリ内の `skill-*` のうち
  // 管理対象外（作成途中で落ちた等）で 15 分以上更新の無いものを削除する。
  private async sweep(): Promise<void> {
    for (const [id, snapshot] of this.snapshots)
      if (snapshot.expiresAt <= Date.now()) {
        this.snapshots.delete(id);
        this.retainedBytes -= snapshot.byteLength;
        await fs.rm(snapshot.directory, { recursive: true, force: true });
      }
    const known = new Set(
      [...this.snapshots.values()].map((snapshot) => snapshot.directory),
    );
    try {
      for await (const entry of await fs.opendir(this.cacheDirectory)) {
        if (!entry.isDirectory() || !entry.name.startsWith('skill-')) continue;
        const directory = path.join(this.cacheDirectory, entry.name);
        if (known.has(directory)) continue;
        const stat = await fs.lstat(directory).catch(() => undefined);
        if (stat && stat.mtimeMs + 15 * 60_000 <= Date.now())
          await fs.rm(directory, { recursive: true, force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  // 【補足】SKILL.md を安全に読む（1 MiB まで）。シンボリックリンクを辿らずに開き（O_NOFOLLOW）、
  // 読み取り前後の stat（サイズ・mtime・ctime）とパス側の inode/デバイスを比べて、読み取り中の書き換えや
  // 差し替えを検知したら 'source_changed'。不正な UTF-8 も例外にする（fatal: true）。
  // O_NONBLOCK は FIFO 等の特殊ファイルを開いたときに待ち続けないため【推測】。
  private async manifest(
    root: string,
    file: string,
    source: ManagedRuntimeSkillSource,
  ): Promise<string> {
    await this.checked(root, file, source);
    const handle = await fs.open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > 1024 * 1024)
        failed('invalid_skill_manifest');
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!result.bytesRead) failed('source_changed');
        offset += result.bytesRead;
      }
      const after = await handle.stat();
      const named = await fs.lstat(file);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        named.ino !== before.ino ||
        named.dev !== before.dev
      )
        failed('source_changed');
      await this.checked(root, file, source);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      await handle.close();
    }
  }

  // 【補足】制御操作の入口。共通の前処理: 操作の再検証 → セッションのスキル元を取得 → realpath したルートの
  // 読み取り許可を確認 → 掃除。その後 kind ごとに処理する:
  // - archive: 自セッション・同じ operationId・期限内のスナップショットから offset 位置のチャンクを読む
  // - candidates: `.qwen/skills` と `.agents/skills` の各サブディレクトリを調べ、SKILL.md を解析して候補を作る
  //   （ソース不可・上限超過・書き換え検知以外のエラーは「互換性なし」の候補として返す）
  // - snapshot: 同じ操作の作成済みがあれば再利用し、無ければ「コピーしながら走査」と「再走査」の 2 回の
  //   ダイジェストが要求の digest と一致することを確認してから tar.gz を作る
  async control(
    sessionId: string,
    operation: ManagedRuntimeSkillControl,
  ): Promise<Record<string, unknown>> {
    if (this.closed) failed('skill_source_unavailable');
    const op = parseManagedRuntimeSkillControl(operation);
    const source = await this.source(sessionId);
    const root = await fs.realpath(source.directory);
    if (!(await source.admits(root))) failed('skill_source_unavailable');
    await this.sweep();
    if (op.kind === 'extension-skill-archive') {
      const snapshot = this.snapshots.get(op.preparationId);
      if (
        !snapshot ||
        snapshot.sessionId !== sessionId ||
        snapshot.operationId !== op.operationId ||
        snapshot.expiresAt <= Date.now() ||
        op.offset > snapshot.byteLength
      )
        failed('skill_snapshot_unavailable');
      const handle = await fs.open(
        path.join(snapshot.directory, 'skill.tar.gz'),
        'r',
      );
      try {
        const buffer = Buffer.alloc(
          Math.min(CHUNK_BYTES, snapshot.byteLength - op.offset),
        );
        const { bytesRead } = await handle.read(
          buffer,
          0,
          buffer.length,
          op.offset,
        );
        if (
          bytesRead !== buffer.length ||
          !(await source.admits(root)) ||
          this.closed
        )
          failed('skill_snapshot_unavailable');
        return {
          operationId: op.operationId,
          preparationId: op.preparationId,
          offset: op.offset,
          totalBytes: snapshot.byteLength,
          base64: buffer.toString('base64'),
        };
      } finally {
        await handle.close();
      }
    }
    if (op.kind === 'extension-skill-candidates') {
      const candidates: ManagedRuntimeSkillCandidate[] = [];
      const names = new Set<string>();
      const budget = { bytes: 0, entries: 0 };
      // 【補足】budget は全候補で共有する走査上限（総バイト数・要素数）。candidateBytes は応答 JSON の大きさ（2 MiB 上限）。
      let candidateBytes = 0;
      for (const provider of SKILL_PROVIDER_CONFIG_DIRS) {
        const relative = `${provider}/skills`;
        const base = path.join(root, relative);
        try {
          await this.checked(root, base, source);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const entries = await boundedEntries(
          base,
          1024,
          'skill_candidate_limit',
        );
        for (const entry of entries) {
          if (!entry.isDirectory()) {
            if (entry.isSymbolicLink()) failed('skill_source_unavailable');
            continue;
          }
          if (candidates.length >= 256) failed('skill_candidate_limit');
          const relativePath = `${relative}/${entry.name}`;
          const directory = path.join(root, relativePath);
          let candidate: ManagedRuntimeSkillCandidate;
          try {
            const manifest = path.join(directory, 'SKILL.md');
            const content = await this.manifest(root, manifest, source);
            const skill = parseManagedSkillContent(content, manifest);
            if (
              skill.name.length > 256 ||
              skill.description.length > 4096 ||
              skill.description.includes('\0')
            )
              failed('invalid_skill_manifest');
            const observed = await this.scan(root, directory, source, budget);
            if (
              observed.files.filter(
                (file) => file === 'SKILL.md' || file.endsWith('/SKILL.md'),
              ).length !== 1
            )
              failed('invalid_skill_manifest');
            candidate = {
              name: skill.name,
              description: skill.description,
              path: relativePath,
              digest: observed.digest,
              // 【補足】SKILL_PROVIDER_CONFIG_DIRS の順（.qwen → .agents）、各ディレクトリ内は名前順で走査するので、
              // 同名スキルは後に見つかった方が shadowed になる。
              shadowed: names.has(skill.name),
              compatible: true,
            };
            names.add(skill.name);
          } catch (error) {
            // 【補足】走査中に消えた（ENOENT）スキルは候補から外し、ソース全体に関わる致命的エラーは再送出する。
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            if (
              error instanceof Error &&
              [
                'skill_source_unavailable',
                'skill_source_limit',
                'source_changed',
              ].includes(error.message)
            )
              throw error;
            candidate = {
              name: entry.name,
              description: '',
              path: relativePath,
              digest: createHash('sha256').update(relativePath).digest('hex'),
              shadowed: false,
              compatible: false,
              error: 'Unsupported or invalid Skill content.',
            };
          }
          candidateBytes += Buffer.byteLength(JSON.stringify(candidate));
          if (candidateBytes > 2 * 1024 * 1024) failed('skill_candidate_limit');
          candidates.push(candidate);
        }
      }
      if (!(await source.admits(root)) || this.closed)
        failed('skill_source_unavailable');
      return { operationId: op.operationId, candidates };
    }
    // 【補足】ここから snapshot 操作。冪等（idempotent）にするため、同じセッション・operationId の作成済みが
    // あればそれを返す（内容が違えば衝突）。同時作成は 2 件・保持は合計 256 件まで。
    const identity = JSON.stringify([op.path, op.digest]);
    const existing = [...this.snapshots.entries()].find(
      ([, value]) =>
        value.sessionId === sessionId && value.operationId === op.operationId,
    );
    if (existing) {
      if (existing[1].identity !== identity) failed('skill_snapshot_conflict');
      return this.descriptor(op.operationId, existing[0], existing[1]);
    }
    if (this.preparing >= 2 || this.snapshots.size + this.preparing >= 256)
      failed('skill_snapshot_capacity');
    const key = `${sessionId}\0${op.operationId}`;
    if (this.pending.has(key)) failed('skill_snapshot_pending');
    this.pending.add(key);
    this.preparing++;
    let temporary: string | undefined;
    try {
      await fs.mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
      temporary = await fs.mkdtemp(path.join(this.cacheDirectory, 'skill-'));
      const copied = path.join(temporary, 'source');
      await fs.mkdir(copied);
      const directory = path.join(root, op.path);
      // 【補足】1 回目はファイルを copied にコピーしながらダイジェストを取り、2 回目はコピーせずに再計算する。
      // 両方が要求の digest と一致すれば、コピー中に元が変わっていないと判断できる。
      const first = await this.scan(
        root,
        directory,
        source,
        { bytes: 0, entries: 0 },
        copied,
      );
      const second = await this.scan(root, directory, source, {
        bytes: 0,
        entries: 0,
      });
      if (
        first.files.filter(
          (file) => file === 'SKILL.md' || file.endsWith('/SKILL.md'),
        ).length !== 1
      )
        failed('invalid_skill_manifest');
      if (first.digest !== op.digest || second.digest !== first.digest)
        failed('source_changed');
      const manifest = path.join(copied, 'SKILL.md');
      if ((await fs.stat(manifest)).size > 1024 * 1024)
        failed('invalid_skill_manifest');
      parseManagedSkillContent(await fs.readFile(manifest, 'utf8'), manifest);
      if (source.origin) {
        const name = '.qwen-managed-skill-origin.json';
        await fs.writeFile(
          path.join(copied, name),
          JSON.stringify({
            version: 1,
            ...source.origin,
            path: op.path,
            digest: op.digest,
          }),
          { mode: 0o644 },
        );
        await fs.chmod(path.join(copied, name), 0o644);
        first.files.push(name);
        first.files.sort();
      }
      // 【補足】portable / noMtime でユーザー名や更新時刻を含めず、同じ内容から同じアーカイブを作りやすくする。
      const archive = path.join(temporary, 'skill.tar.gz');
      await tar.create(
        {
          cwd: copied,
          file: archive,
          gzip: true,
          portable: true,
          noMtime: true,
        },
        first.files,
      );
      const byteLength = (await fs.stat(archive)).size;
      if (
        byteLength > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES ||
        this.retainedBytes + byteLength > MAX_RETAINED_BYTES
      )
        failed('skill_snapshot_capacity');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(archive)) hash.update(chunk);
      await fs.rm(copied, { recursive: true, force: true });
      await fs.utimes(temporary, new Date(), new Date());
      if (!(await source.admits(root)) || this.closed)
        failed('skill_source_unavailable');
      const snapshot: Snapshot = {
        sessionId,
        operationId: op.operationId,
        identity,
        directory: temporary,
        sourceDigest: hash.digest('hex'),
        byteLength,
        expiresAt: Date.now() + 15 * 60_000,
      };
      // 【補足】登録が済んだら temporary を undefined にして、finally での削除対象から外す。
      const preparationId = randomUUID();
      this.snapshots.set(preparationId, snapshot);
      this.retainedBytes += byteLength;
      temporary = undefined;
      return this.descriptor(op.operationId, preparationId, snapshot);
    } finally {
      this.preparing--;
      this.pending.delete(key);
      if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    }
  }

  // 【補足】snapshot 操作の応答（アーカイブの ID・ダイジェスト・サイズ）。
  private descriptor(
    operationId: string,
    preparationId: string,
    snapshot: Snapshot,
  ) {
    return {
      operationId,
      preparationId,
      sourceDigest: snapshot.sourceDigest,
      byteLength: snapshot.byteLength,
    };
  }

  // 【補足】root から file までの各パス要素を lstat し、シンボリックリンクや特殊ファイル（デバイス・FIFO 等）が
  // 途中に無いことを確認する。最後に realpath が root の内側にあり、admits() が許可することも確かめる。
  // 経路のどこかで外部へ抜けるリンクを使ったディレクトリ脱出（path traversal）を防ぐ。
  private async checked(
    root: string,
    file: string,
    source: ManagedRuntimeSkillSource,
  ): Promise<void> {
    const relative = path.relative(root, file);
    if (!contains(root, file)) failed('skill_source_unavailable');
    let cursor = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment);
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))
        failed('skill_source_unavailable');
    }
    const real = await fs.realpath(file);
    if (!contains(root, real) || !(await source.admits(real)))
      failed('skill_source_unavailable');
  }

  // 【補足】スキルディレクトリを再帰的に走査し、内容のダイジェストとファイル一覧を返す。
  // - ダイジェストは各ファイルの [相対名, サイズ, モード] と本文を順に SHA-256 へ投入して作る（名前順なので決定的）
  // - destination 指定時は同時にそこへコピーする（flags: 'wx' で既存ファイルの上書きを拒否）
  // - budget で要素数・展開後サイズ・パス長の合計を制限する（アーカイブ展開側の上限と同じ値）
  // - 各ファイルとディレクトリで読み取り前後の stat を比べ、変化があれば 'source_changed'
  private async scan(
    root: string,
    directory: string,
    source: ManagedRuntimeSkillSource,
    budget: { bytes: number; entries: number; pathBytes?: number },
    destination?: string,
  ): Promise<{ digest: string; files: string[] }> {
    const hash = createHash('sha256');
    const files: string[] = [];
    await this.checked(root, directory, source);
    const visit = async (relative: string): Promise<void> => {
      const current = path.join(directory, relative);
      const before = await fs.lstat(current);
      const entries = await boundedEntries(
        current,
        MAX_ARCHIVE_ENTRIES - budget.entries,
        'skill_source_limit',
      );
      budget.entries += entries.length;
      for (const entry of entries) {
        if (privateNames.has(entry.name) || entry.name.startsWith('.env.'))
          continue;
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (Buffer.byteLength(name) > 4096) failed('skill_source_limit');
        budget.pathBytes = (budget.pathBytes ?? 0) + Buffer.byteLength(name);
        if (budget.pathBytes > MAX_ARCHIVE_PATH_BYTES)
          failed('skill_source_limit');
        const file = path.join(directory, name);
        await this.checked(root, file, source);
        if (entry.isDirectory()) {
          await visit(name);
          continue;
        }
        const handle = await fs.open(
          file,
          constants.O_RDONLY |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0),
        );
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) failed('skill_source_unavailable');
          budget.bytes += stat.size;
          if (
            budget.bytes > MAX_ARCHIVE_EXPANDED_BYTES ||
            budget.entries > MAX_ARCHIVE_ENTRIES
          )
            failed('skill_source_limit');
          // 【補足】実行ビットの有無だけを残し、パーミッションを 0o755 / 0o644 の 2 種類に正規化する。
          const mode = stat.mode & 0o111 ? 0o755 : 0o644;
          hash.update(JSON.stringify([name, stat.size, mode]));
          const sink = destination
            ? (() => {
                const target = path.join(destination, name);
                return fs
                  .mkdir(path.dirname(target), { recursive: true })
                  .then(() => createWriteStream(target, { mode, flags: 'wx' }));
              })()
            : Promise.resolve(
                new Writable({
                  write(_chunk, _encoding, done) {
                    done();
                  },
                }),
              );
          // 【補足】pipeline（ストリーム連結）: 読み取り → Transform（ハッシュ計算と stat 時のサイズ超過検知）→
          // 書き込み先（コピー先ファイル、またはデータを捨てる Writable）。autoClose: false でハンドルは finally で閉じる。
          let read = 0;
          await pipeline(
            handle.createReadStream({ autoClose: false }),
            new Transform({
              transform(chunk, _encoding, done) {
                read += chunk.length;
                if (read > stat.size) {
                  done(new Error('source_changed'));
                  return;
                }
                hash.update(chunk);
                done(null, chunk);
              },
            }),
            await sink,
          );
          if (destination) await fs.chmod(path.join(destination, name), mode);
          const after = await handle.stat();
          const named = await fs.lstat(file);
          if (
            stat.ino !== after.ino ||
            stat.size !== after.size ||
            stat.mtimeMs !== after.mtimeMs ||
            stat.ctimeMs !== after.ctimeMs ||
            named.ino !== stat.ino ||
            named.dev !== stat.dev
          )
            failed('source_changed');
          await this.checked(root, file, source);
          files.push(name);
        } finally {
          await handle.close();
        }
      }
      const after = await fs.lstat(current);
      if (
        before.ino !== after.ino ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        failed('source_changed');
    };
    await visit('');
    return { digest: hash.digest('hex'), files };
  }
}

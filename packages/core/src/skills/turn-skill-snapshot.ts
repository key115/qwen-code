/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realpathNearestExisting } from '../utils/paths.js';
import { parseAgentPluginSkill } from '../extension/agent-plugins-v1/skills.js';
import { parseSkillContent } from './skill-load.js';
import { SkillActivationRegistry } from './skill-activation.js';
import type { SkillManager } from './skill-manager.js';
import type { SkillConfig } from './types.js';

// 【補足】このファイルの役割: 1 ターン（1 回のプロンプト処理）の間だけ使う「スキルのスナップショット」を作り、
// そのターン中のスキル解決をスナップショットに固定する仕組みを提供する。
// - prepareTurnSkillSnapshot(): 選択されたスキルのディレクトリを一時ディレクトリへ読み取り専用でコピーし、
//   内容のハッシュ（digest）を計算する。コピー中に元ファイルが変わったら失敗させる。
// - runWithTurnSkillSnapshot(): AsyncLocalStorage を使い、そのターンの非同期処理全体から
//   getTurnSkillSnapshot() でスナップショットを参照できるようにする。
// - 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（ACP のプロンプト処理）、
//   skill-manager.ts の loadSkillForRuntime()/isSkillActive()、permissions/permission-manager.ts、
//   hooks/hookRunner.ts。
// 目的【推測】: ターン途中でディスク上のスキルが書き換えられても、モデルに提示した内容と
// 実行される内容が一致することを保証し、指定された digest のリビジョンでの実行を担保するため。

// 【補足】スナップショットの上限（エントリ数 4096、合計 64MiB、ディレクトリ深さ 32）。
// 巨大・深すぎるスキルディレクトリでのリソース枯渇を防ぐ。
const MAX_ENTRIES = 4096;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 32;

// 【補足】スナップショット内のスキル設定。filePath はコピー先を指し、sourceFilePath に元のパスを保持する。
// `extends` はインターフェースの継承で、Java の interface 継承と同様。
export interface TurnSkillConfig extends SkillConfig {
  readonly sourceFilePath: string;
}

// 【補足】スナップショット本体。id は一時ディレクトリ名、digest はスキル群の内容ハッシュ（SHA-256）。
// `version: 1` はリテラル型で、値 1 しか取れない。
export interface TurnSkillSnapshot {
  readonly version: 1;
  readonly id: string;
  readonly digest: string;
  readonly skills: readonly TurnSkillConfig[];
}

// 【補足】スナップショットの「貸出（lease）」。利用者は使い終わったら dispose() で一時ディレクトリを削除する。
export interface TurnSkillSnapshotLease {
  readonly snapshot: TurnSkillSnapshot;
  dispose(): Promise<void>;
}

// 【補足】AsyncLocalStorage に格納するビュー。activations はプロジェクトルートごとの
// ターン専用アクティベーションレジストリ（遅延生成）。
interface SnapshotView {
  snapshot: TurnSkillSnapshot;
  activations: Map<string, SkillActivationRegistry>;
}

// 【補足】AsyncLocalStorage は非同期呼び出しチェーンを跨いで値を伝播させる仕組み
// （Java の ThreadLocal に近いが、スレッドではなく async コンテキスト単位）。
const activeView = new AsyncLocalStorage<SnapshotView>();

// 【補足】task をスナップショットを有効にした非同期コンテキストで実行する。task 内（およびそこから
// 起動された await/コールバック）では getTurnSkillSnapshot() がこの snapshot を返す。
export function runWithTurnSkillSnapshot<T>(
  snapshot: TurnSkillSnapshot,
  task: () => T,
): T {
  return activeView.run({ snapshot, activations: new Map() }, task);
}

// 【補足】現在の非同期コンテキストに有効なスナップショットがあれば返す（無ければ undefined）。
export function getTurnSkillSnapshot(): TurnSkillSnapshot | undefined {
  return activeView.getStore()?.snapshot;
}

// A nonblocking hook can outlive the prompt promise and even its Session's
// notification registry. Keep the originating files until the actual task settles.
// ノンブロッキングのフックは、プロンプトの Promise や Session の通知レジストリよりも長生きしうる。
// 実際のタスクが完了するまで、元になったファイル（スナップショット）を保持しておく。
// 【補足】WeakMap はキー（snapshot）が GC されれば自動的にエントリも消える Map。値は実行中タスクの数。
const backgroundWork = new WeakMap<TurnSkillSnapshot, number>();

// 【補足】task の実行中はスナップショットの「使用中カウント」を増やし、完了時（成功・失敗問わず finally）に減らす。
// hooks/hookRunner.ts から呼ばれる。acpAgent.ts は hasTurnResourceWork() でこれを確認し、
// 使用中でなければ dispose する。
export function holdTurnResourcesFor<T>(task: Promise<T>): Promise<T> {
  const snapshot = getTurnSkillSnapshot();
  if (!snapshot) return task;
  backgroundWork.set(snapshot, (backgroundWork.get(snapshot) ?? 0) + 1);
  return task.finally(() => {
    const remaining = (backgroundWork.get(snapshot) ?? 1) - 1;
    if (remaining) backgroundWork.set(snapshot, remaining);
    else backgroundWork.delete(snapshot);
  });
}

// 【補足】スナップショットを使うバックグラウンド処理がまだ残っているか。
export function hasTurnResourceWork(snapshot: TurnSkillSnapshot): boolean {
  return backgroundWork.has(snapshot);
}

// 【補足】スナップショット内のスキル（TurnSkillConfig）なら filePath を元のパスに戻したコピーを返し、
// 通常のスキルならそのまま返す。`'sourceFilePath' in skill` は in 演算子による型の絞り込み。
export function getSkillSource(skill: SkillConfig): SkillConfig {
  if ('sourceFilePath' in skill && typeof skill.sourceFilePath === 'string') {
    return { ...skill, filePath: skill.sourceFilePath };
  }
  return skill;
}

/** Treat a staged copy as an alias of its source in file permission rules. （ファイル権限ルール上、ステージングされたコピーを元ファイルの別名として扱う） */
// 【補足】permissions/permission-manager.ts から呼ばれる。filePath がスナップショット内のスキルディレクトリ配下なら
// 対応する元のパスを返し、権限判定を元ファイルに対して行えるようにする。該当しなければ undefined。
export function getTurnSkillSourcePath(filePath: string): string | undefined {
  const snapshot = getTurnSkillSnapshot();
  for (const skill of snapshot?.skills ?? []) {
    const relative = path.relative(path.dirname(skill.filePath), filePath);
    if (
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      // Staging creates regular files under a canonical root. If the actual
      // destination changed, evaluate it under the usual file policy instead
      // of transferring the original Skill's access to a different file.
      // ステージングは正規化されたルートの下に通常ファイルを作る。実際の書き込み先が変わっている
      // （シンボリックリンク等で別の場所を指す）なら、元のスキルのアクセス権を別ファイルへ移すのではなく、
      // 通常のファイルポリシーで評価させる。
      if (realpathNearestExisting(filePath) !== filePath) return undefined;
      return path.join(path.dirname(skill.sourceFilePath), relative);
    }
  }
  return undefined;
}

// 【補足】ターン専用の条件付きスキル用アクティベーションレジストリを返す（スナップショット外なら undefined）。
// プロジェクトルートごとに初回呼び出し時に生成し、スナップショットのスキル + スナップショットに無い
// bundled スキルのうち `paths:` を持ちモデル呼び出し可能なものを対象にする。
// `Pick<SkillManager, 'getCachedSkills'>` は SkillManager からそのメソッドだけを持つ型を作るユーティリティ型
// （テストでモックを渡しやすくする）。skill-manager.ts の isSkillActive()/matchAndActivateByPaths() から呼ばれる。
export function getTurnSkillActivation(
  projectRoot: string,
  manager: Pick<SkillManager, 'getCachedSkills'>,
): SkillActivationRegistry | undefined {
  const view = activeView.getStore();
  if (!view) return undefined;
  let registry = view.activations.get(projectRoot);
  if (!registry) {
    const pinnedNames = new Set(
      view.snapshot.skills.map((skill) => skill.name),
    );
    const bundled = (manager.getCachedSkills('bundled') ?? []).filter(
      (skill) => !pinnedNames.has(skill.name),
    );
    registry = new SkillActivationRegistry(
      [...view.snapshot.skills, ...bundled].filter(
        (skill) => skill.paths?.length && !skill.disableModelInvocation,
      ),
      projectRoot,
    );
    view.activations.set(projectRoot, registry);
  }
  return registry;
}

// 【補足】スキルの比較用メタデータ（パスや level など場所に依存する値を除いた内容）を取り出す。
// コピー後に再解析した結果が元の発見時の内容と一致するかを isDeepStrictEqual で比べるのに使う。
function skillMetadata(skill: SkillConfig) {
  return {
    body: skill.body.trim(),
    description: skill.description,
    allowedTools: skill.allowedTools,
    hooks: skill.hooks,
    model: skill.model,
    argumentHint: skill.argumentHint,
    whenToUse: skill.whenToUse,
    disableModelInvocation: skill.disableModelInvocation === true,
    userInvocable: skill.userInvocable,
    paths: skill.paths,
    priority: skill.priority,
  };
}

// 【補足】ファイルの同一性・変更検出用の「刻印」。デバイス番号・inode・モード・サイズ・更新時刻・変更時刻の組で、
// コピー前後で値が変わっていればファイルが差し替え／変更されたとみなす。
type FileStamp = {
  dev: number;
  ino: number;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function fileStamp(stat: FileStamp): FileStamp {
  const { dev, ino, mode, size, mtimeMs, ctimeMs } = stat;
  return { dev, ino, mode, size, mtimeMs, ctimeMs };
}

/**
 * Captures files outside the live discovery roots. Consumers must keep the
 * lease until native use has settled and must never create one from a public
 * request payload or a client-supplied file path.
 *
 * 日本語
 * 稼働中の探索ルートの外へファイルを取り込む（コピーする）。利用者はネイティブな利用が完了するまで
 * lease を保持しなければならず、公開リクエストのペイロードやクライアントが指定したファイルパスから
 * これを作成してはならない（【推測】任意ファイルの読み出しにつながるため）。
 *
 * 【補足】処理の流れ:
 *  1. 一時ディレクトリ `qwen-turn-skills-XXXX` を作成（baseDirectory 指定時はその下）
 *  2. 各スキルのディレクトリを copyTree() で再帰コピー（シンボリックリンク禁止・上限チェック・
 *     読み取り専用モード）しつつ、各ファイルの SHA-256 を記録
 *  3. コピーした SKILL.md を再解析し、名前とメタデータが元と一致するか検証
 *  4. コピー元の全ファイルの FileStamp を再確認（コピー中の変更検出）
 *  5. 全スキルのハッシュをまとめた digest を計算し、expectedDigest があれば一致を確認
 *  失敗時は一時ディレクトリを削除して例外を投げ直す。
 */
export async function prepareTurnSkillSnapshot(
  skills: readonly SkillConfig[],
  options?: {
    signal?: AbortSignal;
    expectedDigest?: string;
    baseDirectory?: string;
    skillManager?: Pick<SkillManager, 'parseSkillContent'>;
  },
): Promise<TurnSkillSnapshotLease> {
  const signal = options?.signal;
  // 【補足】AbortSignal が中断済みなら即座に例外を投げる。以降の各ループでも同様にチェックし、
  // 中断要求に素早く反応する。
  signal?.throwIfAborted();
  // 【補足】structuredClone で深いコピーを取り、呼び出し元の配列が途中で変更されても影響を受けないようにする。
  const selected = structuredClone(skills);
  const base = options?.baseDirectory ?? tmpdir();
  if (options?.baseDirectory)
    await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(
    path.join(await fs.realpath(base), 'qwen-turn-skills-'),
  );
  const sourceStamps = new Map<string, FileStamp>();
  let entries = 0;
  let bytes = 0;

  // 【補足】source 以下を target へ再帰コピーする内部関数。files には「root からの相対パス（/ 区切り）→
  // 内容ハッシュ」を記録する（空ディレクトリは末尾 '/' のキーで空文字を記録）。
  // シンボリックリンク（realpath が自分自身と異なる）や通常ファイル以外は拒否する。
  async function copyTree(
    source: string,
    target: string,
    root: string,
    files: Map<string, string>,
    depth: number,
  ) {
    signal?.throwIfAborted();
    if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
      throw new Error('Turn skill snapshot exceeds its file limit');
    }
    if ((await fs.realpath(source)) !== source) {
      throw new Error(
        'Turn skill snapshots cannot follow links inside a skill',
      );
    }
    const info = await fs.lstat(source);
    sourceStamps.set(source, fileStamp(info));
    if (info.isDirectory()) {
      await fs.mkdir(target, { mode: 0o700 });
      const children = await fs.opendir(source);
      let empty = true;
      for await (const child of children) {
        empty = false;
        await copyTree(
          path.join(source, child.name),
          path.join(target, child.name),
          root,
          files,
          depth + 1,
        );
      }
      if (empty) {
        // The absence of any file cannot identify an empty companion directory.
        // ファイルが 1 つも無いだけでは空の付属ディレクトリの存在を識別できないので、明示的に記録する。
        files.set(
          path.relative(root, source).split(path.sep).join('/') + '/',
          '',
        );
      }
      return;
    }
    if (!info.isFile()) {
      throw new Error(
        'Turn skill snapshots require regular files and directories',
      );
    }
    if (info.size > MAX_BYTES - bytes) {
      throw new Error('Turn skill snapshot exceeds its byte limit');
    }
    // 【補足】O_NOFOLLOW でシンボリックリンクを辿らずに開き（lstat 後に差し替えられる TOCTOU 対策）、
    // O_NONBLOCK で FIFO などに当たってもブロックしないようにする。開いた後に stat を取り直して
    // lstat 時の刻印と一致するかを確認する。
    const handle = await fs.open(
      source,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!isDeepStrictEqual(fileStamp(await handle.stat()), fileStamp(info))) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
      // A bounded read also covers a file growing after its initial stat.
      // 上限付きの読み取りにより、最初の stat の後でファイルが大きくなった場合も検出できる。
      // 【補足】サイズ + 1 バイトのバッファで読み、読めた量がちょうど size でなければ変更されたと判断する。
      const data = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < data.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(data, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
      const contents = data.subarray(0, offset);
      bytes += offset;
      // 【補足】ハッシュには内容に加えて実行ビット（0o100）も含める。コピー先は読み取り専用（0o400）+
      // 元の実行ビット、`wx` フラグで既存ファイルの上書きを禁止する。
      files.set(
        path.relative(root, source).split(path.sep).join('/'),
        createHash('sha256')
          .update(contents)
          .update(String(info.mode & 0o100))
          .digest('hex'),
      );
      await fs.writeFile(target, contents, {
        mode: 0o400 | (info.mode & 0o100),
        flag: 'wx',
      });
    } finally {
      await handle.close();
    }
  }

  try {
    const captured: TurnSkillConfig[] = [];
    const resourceDigests = [];
    for (const original of selected) {
      signal?.throwIfAborted();
      const originalDirectory = path.dirname(original.filePath);
      const parent = await fs.realpath(path.dirname(originalDirectory));
      const source = path.join(parent, path.basename(originalDirectory));
      const target = path.join(directory, String(captured.length));
      const files = new Map<string, string>();
      await copyTree(source, target, source, files, 0);

      // 【補足】コピーしたスキルファイルを、元のスキルの形式に応じたパーサーで再解析する
      // （agent-plugins-v1 形式 / 拡張機能 / SkillManager 管理の project・user・bundled）。
      const filePath = path.join(target, path.basename(original.filePath));
      const contents = await fs.readFile(filePath, 'utf8');
      let parsed: SkillConfig;
      if (original.extensionSkillFormat === 'agent-plugins-v1') {
        parsed = parseAgentPluginSkill(
          contents,
          filePath,
          path.basename(originalDirectory),
        );
      } else if (original.level === 'extension') {
        parsed = parseSkillContent(contents, filePath);
      } else if (options?.skillManager) {
        parsed = options.skillManager.parseSkillContent(
          contents,
          original.filePath,
          original.level,
        );
      } else {
        throw new Error('Managed skill snapshot requires its discovery parser');
      }
      if (
        parsed.name !== (original.authoredName ?? original.name) ||
        !isDeepStrictEqual(skillMetadata(parsed), skillMetadata(original))
      ) {
        throw new Error(
          'Skill discovery changed while preparing the turn snapshot',
        );
      }
      // 【補足】スキルの識別情報とファイルハッシュ一覧（パス順にソート）を JSON にし、digest 計算の材料にする。
      resourceDigests.push(
        JSON.stringify([
          original.name,
          original.level,
          original.extensionName,
          original.authoredName,
          [...files].sort(([first], [second]) =>
            first < second ? -1 : first > second ? 1 : 0,
          ),
        ]),
      );
      captured.push({
        ...original,
        sourceFilePath: original.filePath,
        filePath,
        skillRoot: target,
      });
    }
    // 【補足】全コピー完了後に、コピー元の全エントリの刻印を取り直して変化が無いことを確認する。
    for (const [source, expected] of sourceStamps) {
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(fileStamp(await fs.lstat(source)), expected)) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
    }
    // 【補足】スキルの並び順に依存しないよう、ソートしてからハッシュを取る。
    const digest = createHash('sha256')
      .update(JSON.stringify(resourceDigests.sort()))
      .digest('hex');
    if (
      options?.expectedDigest !== undefined &&
      options.expectedDigest !== digest
    ) {
      throw new Error(
        'The active skill revision differs from the expected digest',
      );
    }
    return {
      snapshot: {
        version: 1,
        id: path.basename(directory),
        digest,
        skills: captured,
      },
      dispose: () => fs.rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

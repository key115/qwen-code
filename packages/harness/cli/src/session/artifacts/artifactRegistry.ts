/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

import { stat } from 'node:fs/promises';
import {
  isCompactFileToolResult,
  isFileEditResult,
  isFileWriteResult,
  isImageGenResult,
  selectToolResultSideChannel,
  type StructuredPatchHunk,
} from '@qwen-code/core';
import { cloneArtifactEntry } from './artifactProtocol.js';
import { ArtifactReferenceResolver } from './artifactReferenceResolver.js';
import {
  classificationFromArtifactEntry,
  parseArtifactRegistryState,
  serializeArtifactRegistryState,
  type ArtifactClassification,
  type ArtifactRegistryPersistence,
  type ParsedArtifactRegistryState,
} from './artifactRegistryState.js';
export type {
  ArtifactRegistryPersistence,
  PersistedArtifactRegistryState,
} from './artifactRegistryState.js';

// 【補足】このファイルの役割: セッション中にエージェントが作成・編集・提示したファイルを
// 「成果物（artifact）」として登録・管理するレジストリ（ArtifactRegistry）を提供する。
// 入力は 3 系統:
//   1. observeEvent(): ストリームに流れる SDK メッセージ（ツール結果）を観測して自動登録
//   2. present(): present_files ツールによる明示的な提示
//   3. validateExternalSnapshot(): ホストアプリが管理するスナップショットの検証
// 状態は永続化（artifactRegistryStore.ts 経由でセッション状態ファイル）され、
// initialize() で復元される。すべての更新操作は withMutationLock() で直列化され、
// 失敗時は更新前の状態にロールバックされる。
// 主な利用元: sessionArtifactRuntime.ts の SessionArtifactRuntime（このクラスを包んで購読者へ配信）。

// 【補足】get() の戻り値。エントリはコピーで返され Readonly なので、外から変更できない。
export interface RegisteredArtifact {
  readonly entry: Readonly<SDKArtifactInfo>;
}

// 【補足】1 回の観測・提示の結果。snapshot はレジストリ全体が変化したときだけ全量を持ち、
// 変化がなければ null。presented は今回提示されたファイル。
export interface ArtifactRegistryObservation {
  readonly snapshot: SDKArtifactInfo[] | null;
  readonly presented: SDKArtifactInfo[];
  /** Artifacts changed by this exact structured file-tool result. */
  // この構造化ファイルツールの結果によって変更された成果物。
  readonly changedArtifacts: SDKArtifactInfo[];
}

export interface ArtifactPresentationOptions {
  /**
   * Current-turn working artifacts superseded by this explicit delivery.
   * Entries are removed only when their complete metadata is still unchanged.
   */
  // この明示的な受け渡しで置き換えられた、現在のターンの作業中の成果物。
  // メタデータがすべて以前のままの項目だけを削除する。
  readonly supersededArtifacts?: readonly SDKArtifactInfo[];
}

// 【補足】提示できないパスがあったときに投げる例外。present() と validateExternalSnapshot() が
// 使い、presentFilesTool.ts ではこのメッセージがツールのエラー結果として LLM に返る。
export class ArtifactPresentationError extends Error {
  constructor(readonly rejectedPaths: readonly string[]) {
    super(
      `Unable to present ${rejectedPaths.length} file path${
        rejectedPaths.length === 1 ? '' : 's'
      }: ${rejectedPaths.join(', ')}`,
    );
    this.name = 'ArtifactPresentationError';
  }
}

export interface ArtifactRegistryOptions {
  workingDirectory: string;
  initialWorkspaceRoots: readonly string[];
  /** 会话目录可切换时，在每次产物操作开始时读取当前路径上下文。 （セッションの作業ディレクトリが切り替わり得る場合に、成果物の操作を始めるたびに現在のパス情報を読み取るためのコールバック。） */
  getWorkspace?: () => Pick<
    ArtifactRegistryOptions,
    'workingDirectory' | 'initialWorkspaceRoots'
  >;
  persistence?: ArtifactRegistryPersistence;
}

interface ArtifactCandidate {
  path: string;
  classification: ArtifactClassification;
}

interface ArtifactEventMutation {
  changed: boolean;
  presented: SDKArtifactInfo[];
  changedArtifacts: SDKArtifactInfo[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// 【補足】構造化パッチ（diff のハンク）の各行の先頭記号から、追加行数（+）と削除行数（-）を数える。
function countPatchChanges(hunks: readonly StructuredPatchHunk[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions++;
      else if (line.startsWith('-')) deletions++;
    }
  }
  return { additions, deletions };
}

// 【補足】新規ファイルの行数を数える。末尾の改行は最後の空行として数えない。
function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const lineCount = content.split('\n').length;
  return content.endsWith('\n') ? lineCount - 1 : lineCount;
}

// 【補足】1 つの SDK イベントから成果物候補を抽出する。対象はルートエージェントの
// ツール結果（type: 'user' かつ parent_tool_use_id が空）のみで、サブエージェントの結果は無視する。
// tool_result ブロックごとに、構造化結果（toolUseResult のサイドチャネル）の種類で分岐:
//   - ファイル書き込み → 'changed'（新規なら全行を追加行とする）
//   - ファイル編集 → 'changed'（パッチから行数を計算）
//   - 画像生成 → 'changed'（新規・行数 0）
//   - present_files の成功結果 → 'presented'
//   - 圧縮形式のファイルツール結果 → 'changed'（MCP ツール由来のメタデータがある場合は除外）
// エラーになったツール結果（is_error: true）はスキップする。
function extractRootArtifactChanges(event: unknown): ArtifactCandidate[] {
  const envelope = isRecord(event) ? event : undefined;
  if (!envelope || envelope['type'] !== 'user') return [];
  if (
    envelope['parent_tool_use_id'] !== undefined &&
    envelope['parent_tool_use_id'] !== null &&
    envelope['parent_tool_use_id'] !== ''
  ) {
    return [];
  }

  const message = isRecord(envelope['message'])
    ? envelope['message']
    : undefined;
  const content = message?.['content'];
  if (!Array.isArray(content)) return [];
  const resultBlocks = content.filter(
    (block) => isRecord(block) && block['type'] === 'tool_result',
  );
  if (resultBlocks.length === 0) return [];

  const candidates: ArtifactCandidate[] = [];
  for (const [index, block] of resultBlocks.entries()) {
    if (block['is_error'] === true) continue;
    const result = selectToolResultSideChannel(
      envelope['toolUseResult'],
      index,
      resultBlocks.length,
    );
    if (isFileWriteResult(result)) {
      const patchChanges = countPatchChanges(result.structuredPatch);
      const isNew =
        result.originalFile === null || result.originalFile.length === 0;
      candidates.push({
        path: result.filePath,
        classification: {
          kind: 'changed',
          additions: isNew
            ? countContentLines(result.content)
            : patchChanges.additions,
          deletions: isNew ? 0 : patchChanges.deletions,
          is_new: isNew,
        },
      });
    } else if (isFileEditResult(result)) {
      const patchChanges = countPatchChanges(result.structuredPatch);
      candidates.push({
        path: result.filePath,
        classification: {
          kind: 'changed',
          additions: patchChanges.additions,
          deletions: patchChanges.deletions,
          is_new: result.originalFile.length === 0,
        },
      });
    } else if (isImageGenResult(result)) {
      candidates.push({
        path: result.filePath,
        classification: {
          kind: 'changed',
          additions: 0,
          deletions: 0,
          is_new: true,
        },
      });
    } else if (
      isRecord(result) &&
      result['type'] === 'present_files' &&
      result['isHardFailure'] === false &&
      Array.isArray(result['files'])
    ) {
      for (const file of result['files']) {
        const filePath = isRecord(file)
          ? asString(file['file_path'])
          : undefined;
        if (filePath === undefined) continue;
        candidates.push({
          path: filePath,
          classification: { kind: 'presented' },
        });
      }
    } else if (
      isCompactFileToolResult(result) &&
      !isRecord(
        selectToolResultSideChannel(
          envelope['mcpMeta'],
          index,
          resultBlocks.length,
        ),
      )
    ) {
      candidates.push({
        path: result.file_path,
        classification: {
          kind: 'changed',
          additions: result.additions,
          deletions: result.deletions,
          is_new: false,
        },
      });
    }
  }
  return candidates;
}

export class ArtifactRegistry {
  private readonly persistence?: ArtifactRegistryPersistence;
  private referenceResolver: ArtifactReferenceResolver;
  private workspaceKey: string;
  // 【補足】正規パス → 成果物エントリ。Map は挿入順を保持するので、snapshot() の順序は登録順。
  private readonly entries = new Map<string, SDKArtifactInfo>();
  // 【補足】直列化ロック用の「最後尾の Promise」。withMutationLock() を参照。
  private mutationTail: Promise<void> = Promise.resolve();
  // 【補足】復元済みスナップショットに含まれている過去のツール結果メッセージの UUID。
  // initialize() で過去イベントを再生するとき、これらは二重に処理しない。
  private coveredToolResultUuids = new Set<string>();

  constructor(private readonly options: ArtifactRegistryOptions) {
    this.persistence = options.persistence;
    this.referenceResolver = new ArtifactReferenceResolver(options);
    this.workspaceKey = JSON.stringify([
      options.workingDirectory,
      options.initialWorkspaceRoots,
    ]);
  }

  snapshot(): SDKArtifactInfo[] {
    return [...this.entries.values()].map(cloneArtifactEntry);
  }

  // 【補足】永続化状態と過去イベントからレジストリを復元する。
  //   1. 永続化データを読み込んでパースする（読み込み失敗・'unknown' なら null を返して復元しない）。
  //   2. 保存済みレコードを 1 件ずつ実ファイルで再検証し、消えた・重複・パスが変わったものは
  //      「保存し直しが必要」としてマークする。
  //   3. 過去イベント（セッション再開時の履歴）を再生して追加分を登録する。
  //   4. 変化があれば永続化し直し、スナップショットを返す。
  // 例外時はエントリとカバー済み UUID を元に戻してから再スローする。
  async initialize(
    historicalEvents: readonly unknown[] = [],
  ): Promise<SDKArtifactInfo[] | null> {
    return this.withMutationLock(async () => {
      let parsed: ParsedArtifactRegistryState = {
        state: 'known',
        records: [],
      };
      if (this.persistence) {
        let stored: unknown;
        try {
          stored = await this.persistence.load();
        } catch {
          return null;
        }
        parsed = parseArtifactRegistryState(stored);
      }
      if (parsed.state === 'unknown') return null;

      const previousEntries = this.cloneEntries();
      const previousCoverage = this.coveredToolResultUuids;
      try {
        this.coveredToolResultUuids = new Set(parsed.coveredToolResultUuids);
        let persistenceNeedsRewrite = false;
        const persistedPresentedPaths = new Set<string>();
        for (const record of parsed.records) {
          const entry = await this.referenceResolver.resolveCandidate(
            record.path,
            record.classification,
          );
          if (!entry) {
            persistenceNeedsRewrite = true;
            continue;
          }
          if (this.entries.has(entry.path)) {
            persistenceNeedsRewrite = true;
            continue;
          }
          this.entries.set(entry.path, entry);
          if (entry.kind === 'presented') {
            persistedPresentedPaths.add(entry.path);
          }
          if (entry.path !== record.path) {
            persistenceNeedsRewrite = true;
          }
        }

        let historyChanged = false;
        for (const event of historicalEvents) {
          // The restored snapshot supersedes only these historical tool results.
          // observeEvent still processes every new live result normally.
          // 復元したスナップショットが置き換えるのは、ここにある過去のツール結果だけ。
          // observeEvent はそれ以降のライブ結果をすべて通常どおり処理する。
          const uuid = isRecord(event) ? event['uuid'] : undefined;
          if (typeof uuid === 'string' && this.coveredToolResultUuids.has(uuid))
            continue;
          historyChanged =
            (await this.addEvent(event, persistedPresentedPaths)).changed ||
            historyChanged;
        }

        if (this.persistence && (persistenceNeedsRewrite || historyChanged)) {
          await this.persist();
        }

        return this.snapshot();
      } catch (error) {
        this.restoreEntries(previousEntries);
        this.coveredToolResultUuids = previousCoverage;
        throw error;
      }
    });
  }

  // 【補足】observeEvent() の簡易版。全体スナップショットだけを返す（変化なしなら null）。
  async processEvent(event: unknown): Promise<SDKArtifactInfo[] | null> {
    const observation = await this.observeEvent(event);
    return observation?.snapshot ?? null;
  }

  // 【補足】ライブのイベントを 1 件観測して登録する。変化も提示もなければ null。
  // 変化があれば永続化する。呼び出し元: SessionArtifactRuntime.observeEvent()。
  async observeEvent(
    event: unknown,
  ): Promise<ArtifactRegistryObservation | null> {
    return this.withMutationLock(async () => {
      const previousEntries = this.cloneEntries();
      try {
        const mutation = await this.addEvent(event);
        if (!mutation.changed && mutation.presented.length === 0) return null;
        if (mutation.changed) {
          await this.persist();
        }
        return {
          snapshot: mutation.changed ? this.snapshot() : null,
          presented: mutation.presented,
          changedArtifacts: mutation.changedArtifacts,
        };
      } catch (error) {
        this.restoreEntries(previousEntries);
        throw error;
      }
    });
  }

  /**
   * Explicitly presents an exact set of files selected by the root agent.
   *
   * Validation is all-or-nothing: a missing or non-file path rejects the call
   * without adding any of the requested files. Unlike automatic discovery, an
   * explicit delivery may register any regular file. A complete snapshot is
   * returned even when every entry was already registered so the remote index
   * can be flushed before the corresponding tool result.
   */
  // ルートエージェントが選択したファイル一式を明示的に提示する。
  // 検証は全件一括で行う。存在しないパスや通常ファイル以外のパスが
  // あれば呼び出しを拒否し、どのファイルも追加しない。
  // 明示的な受け渡しでは自動検出の対象外でも通常ファイルを登録できる。
  // 全項目が登録済みでも完全なスナップショットを返し、対応するツール結果より先に
  // リモートの索引を反映できるようにする。
  async present(
    paths: readonly string[],
    options: ArtifactPresentationOptions = {},
  ): Promise<ArtifactRegistryObservation> {
    return this.withMutationLock(async () => {
      const previousEntries = this.cloneEntries();
      try {
        const presented = new Map<string, SDKArtifactInfo>();
        const rejectedPaths: string[] = [];
        for (const pathname of new Set(paths)) {
          const candidate =
            this.referenceResolver.localPresentationCandidateFromHref(pathname);
          const entry =
            candidate === undefined
              ? undefined
              : await this.referenceResolver.resolveCandidate(candidate);
          if (!entry) {
            rejectedPaths.push(pathname);
            continue;
          }
          presented.set(entry.path, entry);
        }
        if (rejectedPaths.length > 0) {
          throw new ArtifactPresentationError(rejectedPaths);
        }

        // 【補足】既存エントリを再検証してから、今回の提示で不要になった作業中の 'changed'
        // エントリ（内容が変わっていないもの）を取り除き、提示ファイルを登録する。
        let changed = await this.revalidateEntries();
        for (const superseded of options.supersededArtifacts ?? []) {
          if (presented.has(superseded.path)) continue;
          const existing = this.entries.get(superseded.path);
          if (existing?.kind === 'changed' && sameEntry(existing, superseded)) {
            this.entries.delete(superseded.path);
            changed = true;
          }
        }
        for (const entry of presented.values()) {
          const existing = this.entries.get(entry.path);
          if (!existing || !sameEntry(existing, entry)) {
            this.entries.set(entry.path, entry);
            changed = true;
          }
        }
        if (changed) {
          await this.persist();
        }
        return {
          snapshot: this.snapshot(),
          presented: [...presented.values()].map(cloneArtifactEntry),
          changedArtifacts: [],
        };
      } catch (error) {
        this.restoreEntries(previousEntries);
        throw error;
      }
    });
  }

  /**
   * Validates an App-owned full snapshot without replacing the CLI registry.
   * Workspace presentation fields and classifications are retained, while
   * external display fields, canonical paths, and file metadata come from
   * Worker filesystem validation.
   */
  // CLI レジストリを置き換えずに、アプリが管理する完全なスナップショットを検証する。
  // ワークスペース内の表示用フィールドと分類は維持する。外部ファイルの表示用フィールド、
  // 正規化済みパス、ファイルのメタデータには Worker が
  // ファイルシステムで検証した値を使う。
  async validateExternalSnapshot(
    artifacts: readonly SDKArtifactInfo[],
    options: { readonly skipMissingFiles?: boolean } = {},
  ): Promise<SDKArtifactInfo[]> {
    return this.withMutationLock(async () => {
      const resolved: SDKArtifactInfo[] = [];
      const rejectedPaths: string[] = [];
      const canonicalPaths = new Set<string>();
      for (const artifact of artifacts) {
        // App snapshots carry absolute filesystem paths, not Markdown hrefs.
        // Resolve the value literally so legal filename characters such as
        // "%" and "#" are not decoded or rejected as URL syntax.
        // アプリのスナップショットにあるのはファイルシステムの絶対パスであり、Markdown リンクの参照先ではない。
        // 「%」や「#」などファイル名として有効な文字が URL 構文としてデコード
        // されたり拒否されたりしないよう、値をそのままパスとして解決する。
        const entry = await this.referenceResolver.resolveCandidate(
          artifact.path,
          classificationFromArtifactEntry(artifact),
          { allowUnknownMime: true },
        );
        if (!entry && options.skipMissingFiles) {
          // Recovery must not block a Session because an old file was deleted.
          // Only ENOENT is omitted; invalid paths, non-files and access errors
          // still follow the existing snapshot rejection path below.
          // 過去のファイルが削除されていてもセッションの復元を妨げない。
          // 無視するのは ENOENT だけ。不正なパス、通常ファイル以外のパス、
          // アクセスエラーは引き続き以下の処理でスナップショットを拒否する。
          try {
            await stat(artifact.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          }
        }
        if (!entry || canonicalPaths.has(entry.path)) {
          rejectedPaths.push(artifact.path);
          continue;
        }
        canonicalPaths.add(entry.path);
        const isWorkspaceArtifact = entry.relative_path !== undefined;
        const relativePath = isWorkspaceArtifact
          ? (artifact.relative_path ?? entry.relative_path)
          : undefined;
        // The Worker owns file access and upload consistency. Keep App-owned
        // presentation metadata for workspace files, but refresh filesystem
        // metadata from stat so stale callback values cannot affect uploads.
        // ファイルアクセスとアップロードの整合性は Worker が管理する。ワークスペース内の
        // ファイルの表示メタデータはアプリの値を維持し、ファイルシステムのメタデータは
        // stat で更新する。これにより、コールバックの古い値がアップロードに影響しない。
        const size = entry.size;
        const mime = artifact.mime ?? entry.mime;
        const mtime = entry.mtime;
        resolved.push({
          ...entry,
          display_path: isWorkspaceArtifact
            ? artifact.display_path
            : entry.display_path,
          name: isWorkspaceArtifact ? artifact.name : entry.name,
          ...(artifact.group ? { group: { ...artifact.group } } : {}),
          ...(relativePath !== undefined
            ? { relative_path: relativePath }
            : {}),
          ...(size !== undefined ? { size } : {}),
          ...(mime !== undefined ? { mime } : {}),
          ...(mtime !== undefined ? { mtime } : {}),
          ...classificationFromArtifactEntry(artifact),
        });
      }
      if (rejectedPaths.length > 0) {
        throw new ArtifactPresentationError(rejectedPaths);
      }
      return resolved;
    });
  }

  // 【補足】登録済みの 1 ファイルを再検証する。結果:
  //   'not_registered'（未登録） / 'unchanged'（変化なし） /
  //   'changed'（メタデータ更新） / 'unavailable'（消えた・別パスになったので登録解除）
  async revalidate(pathname: string): Promise<
    | { status: 'not_registered' | 'unchanged' }
    | {
        status: 'changed' | 'unavailable';
        snapshot: SDKArtifactInfo[];
      }
  > {
    return this.withMutationLock(async () => {
      const existing = this.entries.get(pathname);
      if (!existing) {
        return { status: 'not_registered' };
      }

      const previousEntries = this.cloneEntries();
      try {
        const refreshed = await this.referenceResolver.resolveCandidate(
          pathname,
          classificationFromArtifactEntry(existing),
        );
        if (!refreshed || refreshed.path !== pathname) {
          this.entries.delete(pathname);
          await this.persist();
          return { status: 'unavailable', snapshot: this.snapshot() };
        }
        if (sameEntry(existing, refreshed)) {
          return { status: 'unchanged' };
        }
        this.entries.set(pathname, refreshed);
        await this.persist();
        return { status: 'changed', snapshot: this.snapshot() };
      } catch (error) {
        this.restoreEntries(previousEntries);
        throw error;
      }
    });
  }

  // 【補足】正規パスでエントリを引く（ロック不要の読み取り。コピーを返す）。
  get(pathname: string): RegisteredArtifact | undefined {
    const entry = this.entries.get(pathname);
    return entry ? { entry: cloneArtifactEntry(entry) } : undefined;
  }

  // 【補足】イベントから候補を取り出してレジストリへ反映する内部処理（ロック内で呼ばれる）。
  // persistedPresentedPaths は initialize() からだけ渡され、「永続化時点で既に提示済みの
  // ファイルを、過去の編集イベントの再生で 'changed' に上書きしない」ために使う。
  private async addEvent(
    event: unknown,
    persistedPresentedPaths?: ReadonlySet<string>,
  ): Promise<ArtifactEventMutation> {
    const changedCandidates = extractRootArtifactChanges(event).flatMap(
      (candidate) => {
        const localPath =
          candidate.classification.kind === 'presented'
            ? this.referenceResolver.localPresentationCandidateFromHref(
                candidate.path,
              )
            : this.referenceResolver.localCandidateFromHref(candidate.path);
        return localPath === undefined
          ? []
          : [{ ...candidate, path: localPath }];
      },
    );
    if (changedCandidates.length === 0) {
      return { changed: false, presented: [], changedArtifacts: [] };
    }

    let changed = await this.revalidateEntries();
    const presented = new Map<string, SDKArtifactInfo>();
    const changedArtifacts = new Map<string, SDKArtifactInfo>();
    for (const candidate of changedCandidates) {
      const entry = await this.referenceResolver.resolveCandidate(
        candidate.path,
        candidate.classification,
      );
      if (!entry) continue;
      const existing = this.entries.get(entry.path);
      if (
        candidate.classification.kind === 'changed' &&
        existing?.kind === 'presented' &&
        persistedPresentedPaths?.has(entry.path)
      ) {
        continue;
      }
      if (!existing) {
        this.entries.set(entry.path, entry);
        if (entry.kind === 'presented') {
          presented.set(entry.path, entry);
        } else {
          changedArtifacts.set(entry.path, entry);
        }
        changed = true;
        continue;
      }
      if (!sameEntry(existing, entry)) {
        this.entries.set(entry.path, entry);
        if (entry.kind === 'presented') {
          presented.set(entry.path, entry);
        } else {
          changedArtifacts.set(entry.path, entry);
        }
        changed = true;
      }
    }
    return {
      changed,
      presented: [...presented.values()].map(cloneArtifactEntry),
      changedArtifacts: [...changedArtifacts.values()].map(cloneArtifactEntry),
    };
  }

  // 【補足】全エントリを実ファイルで再検証し、消えたものは削除、メタデータが変わったものは更新する。
  // 何か変わったら true。新しい候補を処理する前に毎回呼ばれる。
  private async revalidateEntries(): Promise<boolean> {
    let changed = false;
    for (const [canonicalPath, existing] of this.entries) {
      const refreshed = await this.referenceResolver.resolveCandidate(
        canonicalPath,
        classificationFromArtifactEntry(existing),
      );
      if (!refreshed || refreshed.path !== canonicalPath) {
        this.entries.delete(canonicalPath);
        changed = true;
        continue;
      }
      if (!sameEntry(existing, refreshed)) {
        this.entries.set(canonicalPath, refreshed);
        changed = true;
      }
    }
    return changed;
  }

  private async persist(): Promise<void> {
    if (!this.persistence) return;
    await this.persistence.save(
      serializeArtifactRegistryState(this.snapshot(), [
        ...this.coveredToolResultUuids,
      ]),
    );
  }

  // 【補足】非同期の更新処理を 1 つずつ順番に実行するための簡易ミューテックス。
  // JavaScript はシングルスレッドだが、await の間に別の処理が割り込めるので、
  // 「前の処理の Promise（mutationTail）を待ってから実行し、終わったら release() で次へ渡す」
  // というチェーンで直列化している（Java の synchronized / ReentrantLock に相当する役割）。
  // `let release!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  // ロック取得後、ワークスペース（作業ディレクトリ・ルート）が変わっていれば
  // ArtifactReferenceResolver を作り直す。
  private async withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const workspace = this.options.getWorkspace?.();
      if (workspace) {
        const workspaceKey = JSON.stringify([
          workspace.workingDirectory,
          workspace.initialWorkspaceRoots,
        ]);
        if (workspaceKey !== this.workspaceKey) {
          // 同一次异步操作复用同一份解析上下文；目录未变化时不重复 realpath。
          // 1 回の非同期操作の中では同じ解決コンテキストを使い回す。ディレクトリが
          // 変わっていなければ realpath を繰り返さない。
          this.referenceResolver = new ArtifactReferenceResolver(workspace);
          this.workspaceKey = workspaceKey;
        }
      }
      return await operation();
    } finally {
      release();
    }
  }

  // 【補足】ロールバック用に現在のエントリを複製する。restoreEntries() と対で使う。
  private cloneEntries(): Map<string, SDKArtifactInfo> {
    const cloned = new Map<string, SDKArtifactInfo>();
    for (const [canonicalPath, entry] of this.entries) {
      cloned.set(canonicalPath, cloneArtifactEntry(entry));
    }
    return cloned;
  }

  private restoreEntries(entries: Map<string, SDKArtifactInfo>): void {
    this.entries.clear();
    for (const [canonicalPath, entry] of entries) {
      this.entries.set(canonicalPath, entry);
    }
  }
}

// 【補足】2 つのエントリがメタデータ・分類・行数まで完全に一致するかを判定する。
// 一致すれば「変化なし」とみなし、永続化や配信を省く。
function sameEntry(left: SDKArtifactInfo, right: SDKArtifactInfo): boolean {
  const sameMetadata =
    left.path === right.path &&
    left.display_path === right.display_path &&
    left.name === right.name &&
    left.kind === right.kind &&
    left.group?.key === right.group?.key &&
    left.group?.name === right.group?.name &&
    left.relative_path === right.relative_path &&
    left.size === right.size &&
    left.mime === right.mime &&
    left.mtime === right.mtime;
  if (!sameMetadata || left.kind !== right.kind) return false;
  if (left.kind === 'changed' && right.kind === 'changed') {
    return (
      left.additions === right.additions &&
      left.deletions === right.deletions &&
      left.is_new === right.is_new
    );
  }
  return true;
}

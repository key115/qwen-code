/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: record_artifact ツール（ToolNames.RECORD_ARTIFACT）の実装。
// モデルが作成したファイル・URL・拡張機能管理リソースなどを「成果物（artifact）」として登録し、
// クライアント（Web Shell / IDE 等）の成果物パネルに表示できるようにする。
// - 登録は ToolResult.artifacts に ToolArtifact を載せて返すだけで、保存自体は呼び出し側
//   （例: packages/core/src/agents/runtime/agent-core.ts がツール応答の artifacts を受け渡す）が行う。
// - packages/core/src/config/config.ts の createToolRegistry() が isRecordArtifactEnabled() のとき遅延登録する。
// - ロケーター（所在）は workspacePath / managedId / url のどれか 1 つ。workspacePath はシンボリックリンクや
//   Windows の UNC/リダイレクタ経由でワークスペース外へ抜けないよう、厳しく検証する（後半の関数群）。
// - hasControlCharacter / hasUnsafeDisplayPayload / isRecordableDerivedChild は report-findings.ts や
//   packages/core/src/tools/artifact/workspace-auto-record.ts など他ファイルからも再利用される。
// - 参照資料（読んだもの）の登録は record-source.ts（record_source ツール）の担当。
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { isNodeError } from '../utils/errors.js';
import { isWithinRoot } from '../utils/fileUtils.js';
import {
  MAX_DIRECTORY_ARTIFACT_DEPTH,
  collectRecordableWorkspaceFiles,
  pathHasSkippedDirectoryComponent,
} from '../utils/workspace-artifact-directory.js';
import {
  resolveBoundWorkspaceRoot,
  toCanonicalWorkspaceArtifactPath,
} from '../utils/workspace-artifact-path.js';
import type {
  ToolArtifact,
  ToolArtifactKind,
  ToolArtifactStorage,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';

export interface RecordArtifactParams {
  title: string;
  kind?: ToolArtifactKind;
  storage?: Exclude<ToolArtifactStorage, 'published'>;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
}

// 【補足】モデルに見せるツール説明文（プロンプトの一部）。write_file/edit 等が既に自動記録する
// ファイルについて二重登録しないこと、ディレクトリは展開されることなどを指示している。
const DESCRIPTION = `Registers a session artifact so clients can show it in an artifacts panel. Use it after creating a useful file, URL, image, report, notebook, or other intermediate result that the user may want to open later, unless the producing tool already returned artifact metadata. write_file, edit, and notebook_edit already record artifact-like workspace files (csv, html, sql, py, md, json, images, pdf, notebooks, and office documents), so do not call record_artifact again for those paths. Do call it when a shell command created or rewrote such a file, and for other formats such as plain text. When the session creates a remote resource, such as a pull request, issue, or comment submitted via gh, record its URL with kind "link" and the url locator so the user can reopen it later.

Provide exactly one locator: workspacePath, managedId, or url. Do not use the old "path" field.

For workspace files, workspacePath must be relative to the current execution directory (for example "report.csv" or "reports/summary.html") or an absolute path inside the bound workspace. Do not add workspace folder prefixes such as "w/agent/", and do not use ".." to walk up from a worktree. This tool resolves the path and verifies it stays inside the workspace. A regular file is stored as one workspace-root-relative canonical workspacePath. A directory is never stored as an artifact; each recordable file inside it is recorded separately. Word, Excel, PowerPoint, and other office documents use kind "document". A successful file result includes status=available, the canonical workspacePath, and resolvedPath. A successful directory result lists the expanded files instead of "Recorded artifact". If verification fails, the tool returns an error — do not tell the user the artifact can be opened or downloaded.`;

export const ARTIFACT_TITLE_MAX_LENGTH = 200;
export const ARTIFACT_WORKSPACE_PATH_MAX_LENGTH = 500;

const WORKSPACE_PATH_HINT =
  '"workspacePath" must be relative to the current execution directory (for example "report.csv") or an absolute path inside the workspace. Do not add workspace folder prefixes such as "w/agent/".';

type WorkspaceLocatorSuccess = {
  ok: true;
  workspacePath: string;
  resolvedPath: string;
  workspaceRoot: string;
  sizeBytes: number;
  isDirectory?: boolean;
};

type WorkspaceLocatorFailure = {
  ok: false;
  message: string;
  type: ToolErrorType;
};

// 【補足】ok フィールドで成否を判別するユニオン型（判別可能ユニオン）。Java なら Result 型や例外で
// 表すところを、`if (!locator.ok)` の分岐で型が自動的に絞り込まれる（型の絞り込み / narrowing）。
type WorkspaceLocatorResult = WorkspaceLocatorSuccess | WorkspaceLocatorFailure;

class RecordArtifactInvocation extends BaseToolInvocation<
  RecordArtifactParams,
  ToolResult
> {
  constructor(
    params: RecordArtifactParams,
    private readonly config: Config,
  ) {
    super(params);
  }

  override getDescription(): string {
    const workspacePath = this.params.workspacePath;
    const filename =
      typeof workspacePath === 'string'
        ? workspacePath.split('/').at(-1)
        : undefined;
    return `Recording artifact ${filename || this.params.title}`;
  }

  // 【補足】実行の流れ:
  // 1. workspacePath がある場合: 実ファイルシステムで解決・検証（resolveWorkspaceArtifactLocator）。
  //    - 失敗ならエラー結果を返す。
  //    - ディレクトリなら expandDirectoryLocator() で中の記録可能ファイルを 1 件ずつ成果物にする。
  //    - 通常ファイルならタイトルをファイル名にし、呼び出し側のタイトルは説明文に回す（下記参照）。
  // 2. managedId / url の場合: ファイルシステムには触れず、パラメータからそのまま ToolArtifact を作る。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const workspacePathInput = trimOptional(this.params.workspacePath);
    if (workspacePathInput) {
      const locator = await resolveWorkspaceArtifactLocator(
        workspacePathInput,
        this.config,
      );
      if (!locator.ok) {
        return {
          llmContent: locator.message,
          returnDisplay: locator.message,
          error: {
            message: locator.message,
            type: locator.type,
          },
        };
      }

      if (locator.isDirectory) {
        return this.expandDirectoryLocator(locator);
      }

      const callerTitle = this.params.title.trim();
      const filename = path.posix.basename(locator.workspacePath);
      // A filename can be 255 bytes; a stored title stops at 200 characters.
      // ファイル名は 255 バイトまであり得るが、保存されるタイトルは 200 文字までである。
      // 【補足】そのためファイル名がタイトルとして記録可能な場合だけファイル名を使い、そうでなければ
      // 呼び出し側が指定した title をそのまま使う。
      const title = isRecordableDerivedChild(filename, locator.workspacePath)
        ? filename
        : callerTitle;
      const { derivedFromTitle: _callerMarker, ...callerMetadata } =
        this.params.metadata ?? {};
      const callerDescription = trimOptional(this.params.description);
      const derivedDescription =
        !callerDescription && callerTitle !== title ? callerTitle : undefined;
      // The marker is extra JSON. A bag that already fills the store cap
      // cannot carry it, and ingest would drop the record after success.
      // derivedFromTitle マーカーは追加の JSON になる。既にストアの上限（4096 バイト）まで埋まった
      // メタデータにはそれを載せられず、載せるとツールは成功したのに取り込み（ingest）時にレコードが破棄されてしまう。
      // 【補足】呼び出し側の title がファイル名と異なり description が空なら、title を説明文として残し、
      // 「説明文はタイトル由来」という印（derivedFromTitle: true）をメタデータに付ける。
      // 呼び出し側が渡した derivedFromTitle は分割代入で取り除き（_callerMarker）、偽装を防いでいる。
      const markDerived =
        derivedDescription !== undefined &&
        !metadataExceedsBudget(callerMetadata, 'derivedFromTitle');
      const description =
        callerDescription || (markDerived ? derivedDescription : undefined);
      const metadata = markDerived
        ? { ...callerMetadata, derivedFromTitle: true }
        : Object.keys(callerMetadata).length > 0
          ? callerMetadata
          : undefined;
      const artifact: ToolArtifact = {
        title,
        kind: this.params.kind,
        storage: 'workspace',
        ...(description ? { description } : {}),
        workspacePath: locator.workspacePath,
        mimeType: trimOptional(this.params.mimeType),
        sizeBytes: this.params.sizeBytes ?? locator.sizeBytes,
        metadata,
      };
      return {
        llmContent: formatWorkspaceSuccess(artifact.title, locator),
        returnDisplay: formatWorkspaceSuccess(artifact.title, locator),
        artifacts: [artifact],
      };
    }

    const artifact: ToolArtifact = {
      title: this.params.title.trim(),
      kind: this.params.kind,
      storage: this.params.storage ?? inferStorage(this.params),
      description: trimOptional(this.params.description),
      managedId: trimOptional(this.params.managedId),
      url: trimOptional(this.params.url),
      mimeType: trimOptional(this.params.mimeType),
      sizeBytes: this.params.sizeBytes,
      metadata: this.params.metadata,
    };

    return {
      llmContent: `Recorded artifact "${artifact.title}".`,
      returnDisplay: `Recorded artifact **${artifact.title}**.`,
      artifacts: [artifact],
    };
  }

  // 【補足】ディレクトリが指定されたときの処理。ディレクトリ自体は成果物にせず、
  // collectRecordableWorkspaceFiles()（utils/workspace-artifact-directory.ts）で記録可能なファイルを集め、
  // 1 ファイル 1 成果物に展開する。各成果物には metadata.expandedFromDirectory = true を付ける。
  // スキップ対象ディレクトリ（node_modules・.git 等）・空ディレクトリ・メタデータ超過はエラーを返す。
  private async expandDirectoryLocator(
    locator: WorkspaceLocatorSuccess,
  ): Promise<ToolResult> {
    const worktreeRoot = this.config.getWorktreeRoot?.();
    if (pathHasSkippedDirectoryComponent(locator.workspacePath, worktreeRoot)) {
      const message = [
        `Failed to record artifact: "${locator.workspacePath}" is a skipped directory and cannot be recorded.`,
        WORKSPACE_PATH_HINT,
      ].join('\n');
      return {
        llmContent: message,
        returnDisplay: message,
        error: {
          message,
          type: ToolErrorType.TARGET_IS_DIRECTORY,
        },
      };
    }
    let collected: {
      files: string[];
      truncated: boolean;
      depthLimited: boolean;
      unreadable: boolean;
      skippedUnrecordable: number;
    };
    try {
      collected = await collectRecordableWorkspaceFiles(
        locator.resolvedPath,
        locator.workspacePath,
        locator.workspaceRoot,
        (workspacePath) =>
          isRecordableDerivedChild(
            path.posix.basename(workspacePath),
            workspacePath,
          ),
      );
    } catch (error) {
      const failure = pathInspectFailure(
        error,
        locator.resolvedPath,
        locator.workspacePath,
        `Failed to record artifact: could not inspect "${locator.workspacePath}" (${error instanceof Error ? error.message : String(error)}).`,
      );
      return {
        llmContent: failure.message,
        returnDisplay: failure.message,
        error: {
          message: failure.message,
          type: failure.type,
        },
      };
    }
    if (collected.files.length === 0) {
      const message = [
        collected.depthLimited
          ? `Failed to record artifact: "${locator.workspacePath}" is a directory whose recordable files are deeper than ${MAX_DIRECTORY_ARTIFACT_DEPTH} levels.`
          : `Failed to record artifact: "${locator.workspacePath}" is a directory with no recordable files.`,
        WORKSPACE_PATH_HINT,
      ].join('\n');
      return {
        llmContent: message,
        returnDisplay: message,
        error: {
          message,
          type: ToolErrorType.TARGET_IS_DIRECTORY,
        },
      };
    }

    if (metadataExceedsBudget(this.params.metadata)) {
      const message =
        'Failed to record artifact: metadata is too large to expand a directory.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: {
          message,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      };
    }
    const parentTitle = this.params.title.trim();
    const parentDescription = trimOptional(this.params.description);
    const artifacts: ToolArtifact[] = [];
    for (const workspacePath of collected.files) {
      const title = path.posix.basename(workspacePath).trim();
      const description =
        parentDescription ||
        (parentTitle && parentTitle !== title ? parentTitle : undefined);
      artifacts.push({
        title,
        storage: 'workspace',
        workspacePath,
        metadata: {
          ...this.params.metadata,
          expandedFromDirectory: true,
        },
        ...(description ? { description } : {}),
      });
    }
    const message = formatDirectoryExpansion(locator, {
      ...collected,
      files: artifacts.map((artifact) => artifact.workspacePath!),
    });
    return {
      llmContent: message,
      returnDisplay: message,
      artifacts,
    };
  }
}

export class RecordArtifactTool extends BaseDeclarativeTool<
  RecordArtifactParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.RECORD_ARTIFACT;

  constructor(private readonly config: Config) {
    super(
      RecordArtifactTool.Name,
      ToolDisplayNames.RECORD_ARTIFACT,
      DESCRIPTION,
      Kind.Other,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: {
            type: 'string',
            description:
              'Concise title for a link or managed artifact. A workspace file is recorded and shown under its filename; if this title differs and description is empty, it is kept as the description.',
          },
          kind: {
            type: 'string',
            enum: [
              'file',
              'link',
              'html',
              'image',
              'video',
              'audio',
              'pdf',
              'notebook',
              'document',
              'other',
            ],
            description: 'Best-effort artifact type for client rendering.',
          },
          storage: {
            type: 'string',
            enum: ['workspace', 'external_url', 'managed'],
            description:
              'Storage class. Omit it to infer from the provided locator.',
          },
          description: {
            type: 'string',
            description: 'Optional short description for the user.',
          },
          workspacePath: {
            type: 'string',
            description:
              'Path relative to the current execution directory, or an absolute path inside the bound workspace. The tool verifies a regular file, or expands a directory into one artifact per recordable file.',
          },
          managedId: {
            type: 'string',
            description:
              'Opaque identifier for a resource managed by an extension or tool.',
          },
          url: {
            type: 'string',
            description:
              'HTTP or HTTPS URL that the user can open for details.',
          },
          mimeType: {
            type: 'string',
            description: 'Optional MIME type.',
          },
          sizeBytes: {
            type: 'integer',
            minimum: 0,
            description: 'Optional size in bytes.',
          },
          metadata: {
            type: 'object',
            additionalProperties: {
              anyOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'boolean' },
                { type: 'null' },
              ],
            },
            description:
              'Small primitive metadata bag for client-specific display hints.',
          },
        },
        required: ['title'],
      },
      true,
      false,
      true,
      false,
      // 【補足】上の 4 つの位置引数は isOutputMarkdown=true, canUpdateOutput=false,
      // shouldDefer=true（tool_search 経由で遅延発見）, alwaysLoad=false。最後は searchHint。
      'artifact url link file image report notebook dashboard',
    );
  }

  // 【補足】スキーマ検証の前に、旧 "path" フィールドを使った呼び出しを分かりやすいメッセージで拒否する。
  // エラー時は文字列、問題なければ null を返す（このコードベースのツール検証の約束事）。
  override validateToolParams(params: RecordArtifactParams): string | null {
    if (hasLegacyPathField(params)) {
      return (
        '"path" is not supported; use "workspacePath" for a file in the current execution directory ' +
        '(relative to that directory, or an absolute path inside the workspace). Example: "report.csv".'
      );
    }
    return super.validateToolParams(params);
  }

  // 【補足】値レベルの検証。title/description/mimeType の長さ・制御文字・危険なマークアップ、kind/storage の値、
  // ロケーターがちょうど 1 つであること、storage とロケーターの整合、workspacePath の範囲、URL のスキーム
  // （http/https のみ、認証情報入り URL は拒否）、sizeBytes、metadata を順に確認する。
  // 注意: 冒頭で params.title を trim した値に書き換えている（検証関数だが入力を正規化する副作用がある）。
  // ここではファイルシステムに触れない軽い検査のみで、実在確認は execute() 側で行う。
  protected override validateToolParamValues(
    params: RecordArtifactParams,
  ): string | null {
    params.title = (params.title ?? '').trim();
    const titleError = validateString(
      params.title,
      'title',
      ARTIFACT_TITLE_MAX_LENGTH,
      true,
    );
    if (titleError) {
      return titleError;
    }
    const descriptionError = validateString(
      params.description,
      'description',
      1000,
      false,
    );
    if (descriptionError) {
      return descriptionError;
    }
    const mimeTypeError = validateString(
      params.mimeType,
      'mimeType',
      120,
      false,
    );
    if (mimeTypeError) {
      return mimeTypeError;
    }
    if (params.kind && !isArtifactKind(params.kind)) {
      return '"kind" must be a supported artifact kind';
    }
    if (
      params.storage &&
      params.storage !== 'workspace' &&
      params.storage !== 'external_url' &&
      params.storage !== 'managed'
    ) {
      return '"storage" must be workspace, external_url, or managed';
    }
    const locators = [
      trimOptional(params.workspacePath),
      trimOptional(params.managedId),
      trimOptional(params.url),
    ].filter(Boolean);
    if (locators.length !== 1) {
      return 'Provide exactly one of "workspacePath", "managedId", or "url"';
    }

    const inferredStorage = inferStorage(params);
    if (params.storage && params.storage !== inferredStorage) {
      return `"storage" must be "${inferredStorage}" for the provided locator`;
    }

    if (params.workspacePath) {
      const workspacePathError = validateWorkspacePath(
        params.workspacePath,
        this.config.getTargetDir(),
        this.config.getWorktreeRoot?.(),
      );
      if (workspacePathError) {
        return workspacePathError;
      }
    }
    if (params.managedId) {
      const managedIdError = validateManagedId(params.managedId);
      if (managedIdError) {
        return managedIdError;
      }
    }
    if (params.url) {
      try {
        const parsed = new URL(params.url);
        if (parsed.username || parsed.password) {
          return '"url" must not include credentials';
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return '"url" must use http or https';
        }
      } catch {
        return '"url" must be a valid URL';
      }
    }
    if (
      params.sizeBytes !== undefined &&
      (!Number.isSafeInteger(params.sizeBytes) || params.sizeBytes < 0)
    ) {
      return '"sizeBytes" must be a non-negative safe integer';
    }
    const metadataError = validateMetadata(params.metadata);
    if (metadataError) {
      return metadataError;
    }

    return null;
  }

  protected createInvocation(
    params: RecordArtifactParams,
  ): ToolInvocation<RecordArtifactParams, ToolResult> {
    return new RecordArtifactInvocation(params, this.config);
  }
}

// 【補足】指定されたロケーターから storage 種別を推定する（workspacePath → workspace、
// managedId → managed、それ以外 → external_url）。
function inferStorage(
  params: Pick<RecordArtifactParams, 'workspacePath' | 'managedId' | 'url'>,
): Exclude<ToolArtifactStorage, 'published'> {
  if (trimOptional(params.workspacePath)) {
    return 'workspace';
  }
  if (trimOptional(params.managedId)) {
    return 'managed';
  }
  return 'external_url';
}

// 【補足】前後の空白を除き、空文字なら undefined にする。`value?.trim()` は value が undefined なら
// 例外にならず undefined を返す（オプショナルチェーン）。
function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// 【補足】文字列パラメータの共通検証。必須チェック、最大長、制御文字（description だけは改行・タブを許可）、
// 表示用フィールドでの HTML/スクリプト混入を順に確認し、問題があればエラーメッセージを返す。
function validateString(
  value: string | undefined,
  field: string,
  maxLength: number,
  required: boolean,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return required ? `Missing or empty "${field}"` : null;
  }
  if (trimmed.length > maxLength) {
    return `"${field}" exceeds ${maxLength} characters`;
  }
  if (hasControlCharacter(trimmed, field === 'description')) {
    return `"${field}" contains control characters`;
  }
  if (isDisplayField(field) && hasUnsafeDisplayPayload(trimmed)) {
    return `"${field}" contains unsafe markup`;
  }
  return null;
}

// 【補足】managedId は不透明な ID でなければならず、パス区切りや `..`、絶対パスを含むものは拒否する
// （パストラバーサル対策）。
function validateManagedId(value: string): string | null {
  const trimmed = value.trim();
  const stringError = validateString(trimmed, 'managedId', 200, true);
  if (stringError) {
    return stringError;
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    path.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed)
  ) {
    return '"managedId" must be an opaque managed resource id';
  }
  return null;
}

function isDisplayField(field: string): boolean {
  return (
    field === 'title' ||
    field === 'description' ||
    field === 'mimeType' ||
    field === 'workspacePath' ||
    field === 'managedId'
  );
}

// 【補足】制御文字の検出。C0 制御文字・DEL に加え、ゼロ幅文字（U+200B〜200F）、行/段落区切り
// （U+2028/2029）、双方向テキスト制御（U+202A〜202E, U+2066〜2069 — 表示上の文字順を偽装する
// 「Trojan Source」系の攻撃に使われる）、BOM（U+FEFF）を不正とみなす。
// allowLineWhitespace=true ならタブ・LF・CR だけは許可する。
export function hasControlCharacter(
  value: string,
  allowLineWhitespace = false,
): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      allowLineWhitespace &&
      (code === 0x09 || code === 0x0a || code === 0x0d)
    ) {
      continue;
    }
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】クライアント UI に表示される文字列に、HTML タグ、HTML 文字参照（&#..; / &name;）、
// javascript: スキーム、危険な data: URL、onclick= のようなイベントハンドラー属性が含まれていないかを
// 正規表現で検出する（XSS 対策）。
export function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

// 【補足】validateToolParamValues から呼ばれる workspacePath の事前検証。
// - 制御文字・危険マークアップ、UNC/リダイレクタ経由パス、非 Windows 上の Windows 絶対パスを拒否。
// - 絶対パスなら、symlink を解決した上でバインド済みワークスペースルートの内側にあるかを確認。
// - 相対パスなら、正規化後に `..` で上に抜けないかを確認。
function validateWorkspacePath(
  value: string,
  cwd: string,
  worktreeRoot?: string,
): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return 'Missing or empty "workspacePath"';
  }
  if (hasControlCharacter(trimmed) || hasUnsafeDisplayPayload(trimmed)) {
    return hasControlCharacter(trimmed)
      ? '"workspacePath" contains control characters'
      : '"workspacePath" contains unsafe markup';
  }
  if (isRedirectorRoutedPath(trimmed) || isForeignWindowsAbsolute(trimmed)) {
    return WORKSPACE_PATH_HINT;
  }
  if (isAbsoluteWorkspaceInput(trimmed)) {
    if (trimmed.length > 4096) {
      return '"workspacePath" exceeds 4096 characters';
    }
    const root = resolveBoundWorkspaceRoot(
      tryResolveForContainment(path.resolve(cwd)) ?? path.resolve(cwd),
      worktreeRoot,
    );
    const comparable = tryResolveForContainment(path.resolve(trimmed));
    if (comparable && !isWithinRoot(comparable, root)) {
      return '"workspacePath" must stay inside the workspace';
    }
    return null;
  }
  if (trimmed.length > ARTIFACT_WORKSPACE_PATH_MAX_LENGTH) {
    return `"workspacePath" exceeds ${ARTIFACT_WORKSPACE_PATH_MAX_LENGTH} characters`;
  }
  const portableNormalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (
    portableNormalized === '..' ||
    portableNormalized.startsWith('../') ||
    path.posix.isAbsolute(portableNormalized)
  ) {
    return '"workspacePath" must stay inside the current execution directory';
  }
  return null;
}

// 【補足】metadata は「キー → プリミティブ値」の小さなオブジェクトに限定する。キー長 120 文字以下、
// 値は string/number(有限)/boolean/null のみ、危険な文字列の禁止、JSON 全体で 4096 バイト以下。
function validateMetadata(
  metadata: Record<string, string | number | boolean | null> | undefined,
): string | null {
  if (metadata === undefined) {
    return null;
  }
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    return '"metadata" must be an object';
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (!key) {
      return '"metadata" keys must not be empty';
    }
    if (key.length > 120) {
      return '"metadata" keys must be 120 characters or fewer';
    }
    if (hasControlCharacter(key) || hasUnsafeDisplayPayload(key)) {
      return '"metadata" keys contain unsafe content';
    }
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      return '"metadata" values must be primitive';
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return '"metadata" numbers must be finite';
    }
    if (
      typeof value === 'string' &&
      (hasControlCharacter(value) || hasUnsafeDisplayPayload(value))
    ) {
      return '"metadata" string values contain unsafe content';
    }
  }
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 4096) {
    return '"metadata" must be 4096 bytes or fewer';
  }
  return null;
}

// 【補足】戻り値型 `kind is ToolArtifactKind` は TypeScript のユーザー定義型ガード。true を返した分岐では
// kind が ToolArtifactKind 型として扱われる（Java の instanceof によるスマートキャストに近い）。
function isArtifactKind(kind: string): kind is ToolArtifactKind {
  return (
    kind === 'file' ||
    kind === 'link' ||
    kind === 'html' ||
    kind === 'image' ||
    kind === 'video' ||
    kind === 'audio' ||
    kind === 'pdf' ||
    kind === 'notebook' ||
    kind === 'document' ||
    kind === 'other'
  );
}

// 【補足】旧パラメータ "path" が（空でない値で）渡されたかを判定する。型定義に path は無いので、
// 交差型（&）で一時的に path?: unknown を足した型として参照している。
function hasLegacyPathField(params: RecordArtifactParams): boolean {
  const raw = params as RecordArtifactParams & { path?: unknown };
  return (
    Object.prototype.hasOwnProperty.call(raw, 'path') &&
    raw.path != null &&
    raw.path !== ''
  );
}

// 【補足】Windows のネットワークリダイレクタ（SMB 等）経由でマシン外に出る可能性のあるパスか判定する。
// 対象: `\\host\share` の UNC パス、`\\?\UNC\...`、`\Device\Mup\...`、ローカルドライブ以外の `\\?\` 形式。
// こうしたパスを記録・stat すると外部ホストへの接続（認証情報の漏えい等）が起こり得るため拒否する【推測】。
function isRedirectorRoutedPath(value: string): boolean {
  // NT junctions often readlink as `\??\UNC\host\share`. Treat that as `\\?\`.
  // NT のジャンクションは readlink すると `\??\UNC\host\share` の形になることが多い。これを `\\?\` として扱う。
  const slashes = value.replace(/\//g, '\\').replace(/^\\\?\?\\/, '\\\\?\\');
  if (/\\Device\\Mup\\/i.test(slashes)) {
    return true;
  }
  // On POSIX, `//repo/file` is a local absolute path, not SMB.
  // POSIX では `//repo/file` はローカルの絶対パスであり、SMB ではない。
  const posixDoubleSlash =
    process.platform !== 'win32' &&
    !value.includes('\\') &&
    /^\/\//.test(value);
  if (
    !posixDoubleSlash &&
    (/^\\\\[^\\?]+(?:\\|$)/.test(slashes) ||
      /^\\\\\?\\[Uu][Nn][Cc]\\/.test(slashes))
  ) {
    return true;
  }
  // `\\?\C:\...` is a local drive; every other `\\?\` form (UNC, Mup,
  // GLOBALROOT, Volume GUID) can leave the machine via the redirector.
  // `\\?\C:\...` はローカルドライブだが、それ以外の `\\?\` 形式（UNC、Mup、GLOBALROOT、
  // ボリューム GUID）はリダイレクタ経由でマシンの外に出る可能性がある。
  return /^\\\\\?\\/.test(slashes) && !/^\\\\\?\\[A-Za-z]:\\/.test(slashes);
}

// 【補足】Windows 以外で `C:...` や `\` 始まりのパスが来たら、このマシンでは意味を持たないので拒否対象にする。
function isForeignWindowsAbsolute(value: string): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  return /^[A-Za-z]:/.test(value) || value.startsWith('\\');
}

function isAbsoluteWorkspaceInput(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    (process.platform === 'win32' && path.win32.isAbsolute(value))
  );
}

// 【補足】モデル向けの成功メッセージ。status / workspacePath / resolvedPath を行ごとに並べ、
// モデルが登録結果を確認できるようにする（ツール説明文 DESCRIPTION の記述と対応）。
function formatWorkspaceSuccess(
  title: string,
  locator: WorkspaceLocatorSuccess,
): string {
  return [
    `Recorded artifact "${title}".`,
    'status: available',
    `workspacePath: ${locator.workspacePath}`,
    `resolvedPath: ${locator.resolvedPath}`,
  ].join('\n');
}

function formatDirectoryExpansion(
  locator: WorkspaceLocatorSuccess,
  collected: {
    files: string[];
    truncated: boolean;
    depthLimited?: boolean;
    unreadable?: boolean;
    skippedUnrecordable?: number;
  },
): string {
  const lines = [
    `Expanded directory "${locator.workspacePath}" into ${collected.files.length} artifacts.`,
    'status: available',
    `workspacePath: ${locator.workspacePath}`,
    `resolvedPath: ${locator.resolvedPath}`,
    'files:',
    ...collected.files.map((file) => `- ${file}`),
  ];
  if (collected.truncated) {
    lines.push(`Recorded the first ${collected.files.length} files.`);
  }
  if (collected.depthLimited) {
    lines.push(
      `Skipped files deeper than ${MAX_DIRECTORY_ARTIFACT_DEPTH} directory levels.`,
    );
  }
  if (collected.unreadable) {
    lines.push('Skipped subdirectories that could not be read.');
  }
  if ((collected.skippedUnrecordable ?? 0) > 0) {
    lines.push(
      `Skipped ${collected.skippedUnrecordable} files whose names cannot be recorded as artifact titles.`,
    );
  }
  return lines.join('\n');
}

// 【補足】マーカー（expandedFromDirectory / derivedFromTitle）を 1 つ足した場合に、
// metadata の JSON が上限 4096 バイトを超えるかを判定する。
function metadataExceedsBudget(
  metadata: Record<string, string | number | boolean | null> | undefined,
  key: 'expandedFromDirectory' | 'derivedFromTitle' = 'expandedFromDirectory',
): boolean {
  const withMarker = { ...metadata, [key]: true };
  return Buffer.byteLength(JSON.stringify(withMarker), 'utf8') > 4096;
}

// 【補足】ファイル名をそのまま成果物タイトルとして記録できるかを判定する（前後に空白が無い、長さ制限内、
// 制御文字・危険マークアップを含まない）。ディレクトリ展開時のフィルターや、acp-bridge の
// packages/acp-bridge/src/sessionArtifacts.ts でも使われる。
export function isRecordableDerivedChild(
  title: string,
  workspacePath: string,
): boolean {
  const trimmedTitle = title.trim();
  const trimmedPath = workspacePath.trim();
  if (title !== trimmedTitle || workspacePath !== trimmedPath) {
    return false;
  }
  return (
    trimmedTitle.length > 0 &&
    trimmedTitle.length <= ARTIFACT_TITLE_MAX_LENGTH &&
    trimmedPath.length <= ARTIFACT_WORKSPACE_PATH_MAX_LENGTH &&
    !hasControlCharacter(trimmedTitle) &&
    !hasUnsafeDisplayPayload(trimmedTitle) &&
    !hasControlCharacter(trimmedPath) &&
    !hasUnsafeDisplayPayload(trimmedPath)
  );
}

function locatorFailure(
  type: ToolErrorType,
  message: string,
): WorkspaceLocatorFailure {
  return { ok: false, type, message };
}

// 【補足】ディレクトリを realpath（symlink 解決）する。解決できなければ path.resolve の結果で代用する。
async function resolveExistingDir(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Compare absolute locators against a realpath'd workspace root. `path.resolve`
 * alone keeps macOS `/var` vs `/private/var` (and similar symlink roots) in
 * different namespaces and false-rejects files that are inside the workspace.
 * Returns undefined when neither the path nor its parent can be realpath'd, so
 * callers do not mix namespaces and call a missing-but-inside path "outside".
 *
 * 日本語
 * 絶対パスのロケーターを、realpath 済みのワークスペースルートと比較するための変換。`path.resolve`
 * だけだと macOS の `/var` と `/private/var`（および同様の symlink ルート）が別の名前空間のままになり、
 * ワークスペース内のファイルを誤って拒否してしまう。パス自身も親ディレクトリも realpath できない場合は
 * undefined を返す。これにより呼び出し側が名前空間を混同して、存在しないがワークスペース内にあるパスを
 * 「外側」と判定することを防ぐ。
 * 【補足】リダイレクタ経由（UNC 等）の経路を含む場合も、実ファイルシステムに触れないよう undefined を返す。
 */
function tryResolveForContainment(absolutePath: string): string | undefined {
  const resolved = path.resolve(absolutePath);
  if (pathHasRedirectorHop(resolved)) {
    return undefined;
  }
  try {
    return realpathSync(resolved);
  } catch {
    try {
      const parent = path.dirname(resolved);
      if (pathHasRedirectorHop(parent)) {
        return undefined;
      }
      return path.join(realpathSync(parent), path.basename(resolved));
    } catch {
      return undefined;
    }
  }
}

// 【補足】symlink を何段まで辿るかの上限。循環リンクで無限ループしないための安全策。
const REDIRECTOR_HOP_LIMIT = 8;

// 【補足】パスのルートから 1 セグメントずつ辿り、途中のどこかがリダイレクタ経由のパスであるか、
// リダイレクタ経由を指す symlink であれば true を返す。途中のディレクトリが UNC 共有への symlink に
// なっているケースを検出するため。
function pathHasRedirectorHop(absolutePath: string): boolean {
  if (isRedirectorRoutedPath(absolutePath)) {
    return true;
  }
  const resolved = path.resolve(absolutePath);
  const root = path.parse(resolved).root;
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..')) {
    return symlinkChainHitsRedirector(resolved);
  }
  let acc = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    acc = path.join(acc, segment);
    if (isRedirectorRoutedPath(acc) || symlinkChainHitsRedirector(acc)) {
      return true;
    }
  }
  return false;
}

// 【補足】symlink の連鎖を最大 REDIRECTOR_HOP_LIMIT 段まで辿り、リンク先がリダイレクタ経由になるかを判定する。
// lstat/readlink は同期 API（*Sync）を使っている。
function symlinkChainHitsRedirector(absolutePath: string): boolean {
  let current = absolutePath;
  for (let hop = 0; hop < REDIRECTOR_HOP_LIMIT; hop++) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch {
      return false;
    }
    if (!lst.isSymbolicLink()) {
      return false;
    }
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      return false;
    }
    if (isRedirectorRoutedPath(target)) {
      return true;
    }
    const next = path.isAbsolute(target)
      ? target
      : path.resolve(path.dirname(current), target);
    if (isRedirectorRoutedPath(next)) {
      return true;
    }
    current = next;
  }
  return false;
}

// 【補足】execute() から呼ばれる、workspacePath の本検証。
// 1. cwd（getTargetDir）とバインド済みワークスペースルートを realpath で求める。
// 2. 候補パスを作り（workspacePathCandidate）、inspectWorkspaceCandidate で実在・範囲・種別を確認する。
// 3. POSIX 上でバックスラッシュを含むパスが見つからなかった場合だけ、`\` を `/` に置き換えた候補で再試行する
//    （POSIX ではバックスラッシュもファイル名に使える文字なので、まずはそのまま試す）。
async function resolveWorkspaceArtifactLocator(
  rawPath: string,
  config: Config,
): Promise<WorkspaceLocatorResult> {
  const worktreeRoot = config.getWorktreeRoot?.();
  const cwd = await resolveExistingDir(config.getTargetDir());
  const root = await resolveExistingDir(
    resolveBoundWorkspaceRoot(cwd, worktreeRoot),
  );
  const first = workspacePathCandidate(rawPath, cwd, root, true);
  if (!first.ok) {
    return first;
  }
  const inspected = await inspectWorkspaceCandidate(
    first.path,
    rawPath,
    cwd,
    root,
    worktreeRoot,
  );
  if (
    inspected.ok ||
    inspected.type !== ToolErrorType.FILE_NOT_FOUND ||
    process.platform === 'win32' ||
    !rawPath.includes('\\')
  ) {
    return inspected;
  }
  const fallback = workspacePathCandidate(rawPath, cwd, root, false);
  if (!fallback.ok || fallback.path === first.path) {
    return inspected;
  }
  return inspectWorkspaceCandidate(
    fallback.path,
    rawPath,
    cwd,
    root,
    worktreeRoot,
  );
}

// 【補足】入力文字列から検査対象の絶対パスを作る。絶対パスならワークスペース外を即座に拒否し、
// 相対パスなら cwd 基準で解決する。preservePosixBackslash=false のときはバックスラッシュを `/` に変換する。
function workspacePathCandidate(
  locator: string,
  cwd: string,
  root: string,
  preservePosixBackslash: boolean,
): { ok: true; path: string } | WorkspaceLocatorFailure {
  if (isRedirectorRoutedPath(locator) || isForeignWindowsAbsolute(locator)) {
    return locatorFailure(
      ToolErrorType.INVALID_TOOL_PARAMS,
      WORKSPACE_PATH_HINT,
    );
  }
  if (isAbsoluteWorkspaceInput(locator)) {
    const absolute = path.resolve(locator);
    const comparable = tryResolveForContainment(absolute);
    if (comparable && !isWithinRoot(comparable, root)) {
      return locatorFailure(
        ToolErrorType.PATH_NOT_IN_WORKSPACE,
        `Failed to record artifact: "${locator}" is outside the workspace.\n${WORKSPACE_PATH_HINT}`,
      );
    }
    return { ok: true, path: absolute };
  }

  const relative =
    preservePosixBackslash && process.platform !== 'win32'
      ? locator
      : locator.replace(/\\/g, '/');
  return { ok: true, path: path.resolve(cwd, relative) };
}

// 【補足】候補パスを実ファイルシステムで検査し、WorkspaceLocatorResult を作る:
// リダイレクタ経由の拒否 → lstat で存在確認 → realpath で symlink 解決 → ワークスペース内か確認 →
// stat で通常ファイル/ディレクトリか確認 → cwd 自身のディレクトリは拒否 →
// ワークスペースルート相対の正規パス（workspacePath）へ変換し長さ等を再検証。
async function inspectWorkspaceCandidate(
  candidate: string,
  rawPath: string,
  cwd: string,
  root: string,
  worktreeRoot?: string,
): Promise<WorkspaceLocatorResult> {
  if (pathHasRedirectorHop(candidate)) {
    return locatorFailure(
      ToolErrorType.PATH_NOT_IN_WORKSPACE,
      `Failed to record artifact: "${rawPath}" resolves outside the workspace.\n${WORKSPACE_PATH_HINT}`,
    );
  }

  try {
    await fs.lstat(candidate);
  } catch (error) {
    return pathInspectFailure(
      error,
      candidate,
      rawPath,
      `Failed to record artifact: could not inspect "${candidate}" (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  let resolved: string;
  try {
    resolved = await fs.realpath(candidate);
  } catch (error) {
    return pathInspectFailure(
      error,
      candidate,
      rawPath,
      `Failed to record artifact: could not resolve "${rawPath}" (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  if (!isWithinRoot(resolved, root)) {
    return locatorFailure(
      ToolErrorType.PATH_NOT_IN_WORKSPACE,
      `Failed to record artifact: "${rawPath}" resolves outside the workspace.\n${WORKSPACE_PATH_HINT}`,
    );
  }

  let st;
  try {
    st = await fs.stat(resolved);
  } catch (error) {
    return pathInspectFailure(
      error,
      resolved,
      rawPath,
      `Failed to record artifact: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!st.isFile() && !st.isDirectory()) {
    return locatorFailure(
      ToolErrorType.TARGET_NOT_REGULAR_FILE,
      `Failed to record artifact: "${resolved}" is not a regular file.\n${WORKSPACE_PATH_HINT}`,
    );
  }

  if (st.isDirectory() && path.resolve(resolved) === path.resolve(cwd)) {
    return locatorFailure(
      ToolErrorType.TARGET_IS_DIRECTORY,
      `Failed to record artifact: "${rawPath}" is the workspace root, which cannot be recorded as a directory artifact.`,
    );
  }

  const workspacePath = toCanonicalWorkspaceArtifactPath(
    resolved,
    cwd,
    worktreeRoot,
  );
  if (!workspacePath) {
    if (st.isDirectory()) {
      return locatorFailure(
        ToolErrorType.TARGET_IS_DIRECTORY,
        `Failed to record artifact: "${rawPath}" is the workspace root, which cannot be recorded as a directory artifact.`,
      );
    }
    return locatorFailure(
      ToolErrorType.PATH_NOT_IN_WORKSPACE,
      `Failed to record artifact: "${rawPath}" could not be converted to a workspace-root-relative path.\n${WORKSPACE_PATH_HINT}`,
    );
  }
  const canonicalError = validateString(
    workspacePath,
    'workspacePath',
    ARTIFACT_WORKSPACE_PATH_MAX_LENGTH,
    true,
  );
  if (canonicalError) {
    return locatorFailure(
      ToolErrorType.INVALID_TOOL_PARAMS,
      canonicalError.includes('exceeds')
        ? `Failed to record artifact: the stored workspace-root-relative path "${workspacePath}" exceeds ${ARTIFACT_WORKSPACE_PATH_MAX_LENGTH} characters.`
        : canonicalError,
    );
  }

  return {
    ok: true,
    workspacePath,
    resolvedPath: resolved,
    workspaceRoot: root,
    sizeBytes: st.isDirectory() ? 0 : st.size,
    ...(st.isDirectory() ? { isDirectory: true } : {}),
  };
}

// 【補足】Node.js のファイル操作エラーの code を ToolErrorType に変換する
// （ENOENT/ENOTDIR → FILE_NOT_FOUND、EACCES/EPERM → PERMISSION_DENIED、その他 → EXECUTION_FAILED）。
function classifyPathError(error: unknown): ToolErrorType {
  if (!isNodeError(error)) {
    return ToolErrorType.EXECUTION_FAILED;
  }
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return ToolErrorType.FILE_NOT_FOUND;
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return ToolErrorType.PERMISSION_DENIED;
  }
  return ToolErrorType.EXECUTION_FAILED;
}

// 【補足】ファイル検査で発生した例外を、モデル向けの分かりやすいエラーメッセージ付き失敗結果に変換する。
function pathInspectFailure(
  error: unknown,
  candidate: string,
  rawPath: string,
  fallbackMessage: string,
): WorkspaceLocatorFailure {
  const type = classifyPathError(error);
  if (type === ToolErrorType.FILE_NOT_FOUND) {
    return locatorFailure(
      type,
      [
        `Failed to record artifact: file not found at "${candidate}".`,
        WORKSPACE_PATH_HINT,
      ].join('\n'),
    );
  }
  if (type === ToolErrorType.PERMISSION_DENIED) {
    return locatorFailure(
      type,
      `Failed to record artifact: permission denied for "${rawPath}".\n${WORKSPACE_PATH_HINT}`,
    );
  }
  return locatorFailure(type, fallbackMessage);
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK クライアントがセッション開始時に指定する「メモリ（永続記憶）」設定の
// 検証・解釈と、メモリファイルの読み込み（プロンプトへの注入用テキスト化）を行うユーティリティ群。
// 「メモリ」とは、エージェントが会話をまたいで覚えておく情報を保存する Markdown 等のファイルのこと。
//   - 生成（generation）: エージェントがメモリを書き出す側の設定（書き込み先ルート、指示プロンプト、ターン完了時の生成可否）
//   - 消費（consumption）: 既存のメモリファイルを読み込み、モデルへのコンテキストとして渡す側の設定
//   - mode 'native': qwen 標準のメモリ機構（プロジェクト/ユーザー単位）を使う。'custom': SDK が場所や指示を指定する
// 主な利用者: packages/harness/cli/daemon-host.ts から再 export され、製品版の SDK デーモン実装が使う。
// 関連: src/thread-manager/thread-session/query/sessionQueryRunner.ts（メモリ用プロンプトの状態管理）、
// テストは sdkMemory.test.ts / sdkMemory.permissions.test.ts。
// 【補足】入力はプロトコル経由の JSON（型不明の unknown）なので、parse 系関数で 1 項目ずつ型と値を検証し、
// 不正なら項目名入りのメッセージで Error を投げる（Java の Bean Validation を手書きしているイメージ）。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  directoryPermissionPattern,
  estimateTextTokens,
  type PermissionUpdate,
} from '@qwen-code/core';

// 【補足】メモリを書き込める（または読むだけの）ディレクトリ。id は SDK 側が付ける識別名、
// access は 'read'（読み取りのみ）か 'read-write'、indexFile はルート内の目次ファイルへの相対パス。
// `type X = {...}` は型エイリアスで、ここでは interface とほぼ同じ役割（オブジェクトの形を表す）。
export type SdkMemoryRoot = {
  id: string;
  path: string;
  access: 'read' | 'read-write';
  indexFile?: string;
};

// 【補足】読み込むメモリファイル 1 件。required が true のファイルは、読めなければ失敗扱いにできる（failureMode 次第）。
export type SdkMemoryConsumptionFile = {
  id: string;
  path: string;
  required: boolean;
};

// 【補足】SDK から受け取るメモリ設定全体（parseSdkMemoryConfig() の戻り値）。
//   - generation.turnComplete: ターン完了時にメモリ生成を行うか。shouldGenerateCallbackId は SDK 側に
//     「生成すべきか」を問い合わせるコールバックの ID、timeoutMs はその待ち時間、onGateError は問い合わせ失敗時の扱い
//   - consumption.maxTokens: 読み込むメモリ全体のトークン上限。overflow は超過時に切り詰めるか（truncate）クエリを失敗させるか
//   - consumption.failureMode: 必須ファイルが読めないとき、構わず続行（best_effort）かクエリ失敗（fail_query）か
// 文字列リテラルのユニオン型（'native' | 'custom'）は Java の enum に近い役割を持つ。
export type SdkMemoryConfig = {
  requester: 'sdk';
  mode: 'native' | 'custom';
  projectScope?: boolean;
  userScope?: boolean;
  generation?: {
    enabled?: boolean;
    roots?: SdkMemoryRoot[];
    prompt?: string;
    turnComplete?: {
      enabled?: boolean;
      shouldGenerateCallbackId?: string;
      timeoutMs?: number;
      onGateError?: 'skip' | 'report_failed';
    };
  };
  consumption?: {
    enabled?: boolean;
    files?: SdkMemoryConsumptionFile[];
    maxTokens?: number;
    overflow?: 'truncate' | 'fail_query';
    failureMode?: 'best_effort' | 'fail_query';
  };
};

// 【補足】読み込み結果の報告（SDK クライアントへ返す）。全体の status と、ファイルごとの status を持つ。
export type SdkMemoryConsumptionResult = {
  status: 'success' | 'partial' | 'failed';
  files: Array<{
    id: string;
    path: string;
    status: 'loaded' | 'missing' | 'failed' | 'truncated';
    error?: string;
  }>;
};

// 【補足】native モードで読み込んだメモリ目次ファイルの状態（core 側のメモリ読み込みが作る情報）。
// buildNativeSdkMemoryConsumptionResult() で SDK 向けの結果に変換する。
type NativeMemoryIndexFileState = {
  scope: string;
  indexPath: string;
  retainIfMissing?: boolean;
  isPartialView?: boolean;
  loadError?: string;
};

// 【補足】loadSdkMemoryConsumption() の戻り値。context はモデルに渡すテキスト（キー sdkMemory）、
// fileStates は読み込んだファイルの内容と更新時刻（後で変更検知に使う【推測】）、fatalError はクエリを失敗させる理由。
export type LoadedSdkMemoryConsumption = {
  context?: Record<string, string>;
  result: SdkMemoryConsumptionResult;
  fileStates: SdkMemoryConsumptionFileState[];
  fatalError?: string;
};

// 【補足】読み込んだファイル 1 件の状態。isPartialView は切り詰めて一部だけ渡したこと、
// retainIfMissing はファイルが存在しなかったが記録として保持することを示す。
export type SdkMemoryConsumptionFileState = {
  filePath: string;
  content: string;
  timestamp: number;
  isPartialView?: boolean;
  retainIfMissing?: boolean;
};

// 【補足】各機能が有効かを判定する。明示的に enabled: false とされない限り有効（既定オン）。
// ターン完了時の生成は、生成機能そのものが有効なときだけ有効になる。
export function resolveSdkMemoryEnablement(config: SdkMemoryConfig): {
  generationEnabled: boolean;
  turnCompleteEnabled: boolean;
  consumptionEnabled: boolean;
} {
  const generationEnabled = config.generation?.enabled !== false;
  return {
    generationEnabled,
    turnCompleteEnabled:
      generationEnabled && config.generation?.turnComplete?.enabled !== false,
    consumptionEnabled: config.consumption?.enabled !== false,
  };
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した後の呼び出し側では、
// value がオブジェクト型として扱われる（Java の instanceof 後のキャストを自動で行うイメージ）。配列と null は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】空白だけでない文字列であることを検証し、違えば項目名（field）入りのエラーを投げる。
function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

// 【補足】パスを絶対パスに正規化する。"~" や "~/xxx" はホームディレクトリに展開する。
// 相対パスは process.cwd()（現在の作業ディレクトリ）基準で解決される。
export function resolveSdkMemoryPath(input: string): string {
  const expanded = input === '~' || input.startsWith(`~${path.sep}`)
    ? path.join(os.homedir(), input.slice(2))
    : input;
  return path.resolve(expanded);
}

// 【補足】generation.roots を検証する。id の重複禁止、access の既定値は 'read-write'。
// indexFile はルートの外を指せないよう、絶対パス（POSIX/Windows 両方）や ".." を含むパスを拒否する
// （パストラバーサル対策。SDK から任意ファイルへの書き込みを許さないため）。
function parseRoots(value: unknown): SdkMemoryRoot[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('memory.generation.roots must be a non-empty array');
  }
  const ids = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`memory.generation.roots[${index}] must be an object`);
    }
    const id = nonEmptyString(entry['id'], `memory.generation.roots[${index}].id`);
    if (ids.has(id)) throw new Error(`duplicate memory root id: ${id}`);
    ids.add(id);
    const rootPath = resolveSdkMemoryPath(
      nonEmptyString(entry['path'], `memory.generation.roots[${index}].path`),
    );
    const access = entry['access'] ?? 'read-write';
    if (access !== 'read' && access !== 'read-write') {
      throw new Error(`memory.generation.roots[${index}].access is invalid`);
    }
    const rawIndexFile = entry['indexFile'];
    let indexFile: string | undefined;
    if (rawIndexFile !== undefined) {
      indexFile = nonEmptyString(
        rawIndexFile,
        `memory.generation.roots[${index}].indexFile`,
      );
      const normalizedIndexFile = indexFile.replaceAll('\\', '/');
      if (
        path.posix.isAbsolute(normalizedIndexFile) ||
        path.win32.isAbsolute(indexFile) ||
        normalizedIndexFile.split('/').includes('..')
      ) {
        throw new Error(
          `memory.generation.roots[${index}].indexFile must stay within its root`,
        );
      }
    }
    return { id, path: rootPath, access, indexFile };
  });
}

// 【補足】consumption.files を検証する。id の重複禁止、required の既定値は false。
function parseConsumptionFiles(
  value: unknown,
): SdkMemoryConsumptionFile[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('memory.consumption.files must be a non-empty array');
  }
  const ids = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`memory.consumption.files[${index}] must be an object`);
    }
    const id = nonEmptyString(entry['id'], `memory.consumption.files[${index}].id`);
    if (ids.has(id)) throw new Error(`duplicate memory consumption id: ${id}`);
    ids.add(id);
    const required = entry['required'];
    if (required !== undefined && typeof required !== 'boolean') {
      throw new Error(`memory.consumption.files[${index}].required must be boolean`);
    }
    return {
      id,
      path: resolveSdkMemoryPath(
        nonEmptyString(entry['path'], `memory.consumption.files[${index}].path`),
      ),
      required: required ?? false,
    };
  });
}

// 【補足】SDK から届いた memory 設定（unknown）を検証して SdkMemoryConfig に変換する。undefined なら設定なし。
// 規則:
//   - requester は必ず 'sdk'、mode は 'native' か 'custom'
//   - native モードでは projectScope と userScope の両方を false にできない（無効化したいなら memory: {} を使う）。
//     また generation / consumption の上書きは受け付けない
//   - custom モードでは generation / consumption の各項目を個別に検証し、enabled の既定値を true で補う
// 【補足】`...(cond ? { x } : {})` は「値があるときだけプロパティを含める」書き方で、
// undefined のプロパティを作らないようにしている。
export function parseSdkMemoryConfig(value: unknown): SdkMemoryConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || value['requester'] !== 'sdk') {
    throw new Error('memory.requester must be "sdk"');
  }
  const mode = value['mode'];
  if (mode !== 'native' && mode !== 'custom') {
    throw new Error('memory.mode must be "native" or "custom"');
  }
  const projectScope = value['projectScope'];
  if (projectScope !== undefined && typeof projectScope !== 'boolean') {
    throw new Error('memory.projectScope must be boolean');
  }
  const userScope = value['userScope'];
  if (userScope !== undefined && typeof userScope !== 'boolean') {
    throw new Error('memory.userScope must be boolean');
  }
  if (mode === 'native') {
    if (projectScope === false && userScope === false) {
      throw new Error(
        'memory native mode requires at least one enabled scope; use memory: {} to disable SDK memory',
      );
    }
    if (value['generation'] !== undefined || value['consumption'] !== undefined) {
      throw new Error(
        'memory mode "native" does not accept generation or consumption overrides',
      );
    }
    return {
      requester: 'sdk',
      mode: 'native',
      ...(projectScope !== undefined ? { projectScope } : {}),
      ...(userScope !== undefined ? { userScope } : {}),
    };
  }

  let generation: SdkMemoryConfig['generation'];
  const rawGeneration = value['generation'];
  if (rawGeneration !== undefined) {
    if (!isRecord(rawGeneration)) throw new Error('memory.generation must be an object');
    const enabled = rawGeneration['enabled'];
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error('memory.generation.enabled must be boolean');
    }
    const roots = parseRoots(rawGeneration['roots']);
    const rawPrompt = rawGeneration['prompt'];
    const prompt =
      rawPrompt === undefined
        ? undefined
        : nonEmptyString(rawPrompt, 'memory.generation.prompt');

    // 【補足】`NonNullable<A['b']>['c']` はインデックスアクセス型で、既存の型定義から入れ子のプロパティ型を取り出している。
    // 【注意: 実装との差異】turnComplete がオブジェクトでないときのエラー文言が
    // "turnComplete.enabled must be boolean" になっている（実際は turnComplete 自体の型エラー）。
    let turnComplete: NonNullable<SdkMemoryConfig['generation']>['turnComplete'];
    const rawTurnComplete = rawGeneration['turnComplete'];
    if (rawTurnComplete !== undefined) {
      if (!isRecord(rawTurnComplete)) {
        throw new Error('memory.generation.turnComplete.enabled must be boolean');
      }
      const turnCompleteEnabled = rawTurnComplete['enabled'];
      if (
        turnCompleteEnabled !== undefined &&
        typeof turnCompleteEnabled !== 'boolean'
      ) {
        throw new Error('memory.generation.turnComplete.enabled must be boolean');
      }
      const rawCallbackId = rawTurnComplete['shouldGenerateCallbackId'];
      const callbackId =
        rawCallbackId === undefined
          ? undefined
          : nonEmptyString(
              rawCallbackId,
              'memory.generation.turnComplete.shouldGenerateCallbackId',
            );
      const timeoutMs = rawTurnComplete['timeoutMs'];
      if (timeoutMs !== undefined &&
          (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new Error('memory.generation.turnComplete.timeoutMs must be positive');
      }
      const onGateError = rawTurnComplete['onGateError'];
      if (onGateError !== undefined && onGateError !== 'skip' && onGateError !== 'report_failed') {
        throw new Error('memory.generation.turnComplete.onGateError is invalid');
      }
      turnComplete = {
        enabled: turnCompleteEnabled ?? true,
        shouldGenerateCallbackId: callbackId,
        timeoutMs,
        onGateError,
      };
    }

    generation = {
      enabled: enabled ?? true,
      roots,
      prompt,
      turnComplete,
    };
  }

  let consumption: SdkMemoryConfig['consumption'];
  const rawConsumption = value['consumption'];
  if (rawConsumption !== undefined) {
    if (!isRecord(rawConsumption)) {
      throw new Error('memory.consumption must be an object');
    }
    const consumptionEnabled = rawConsumption['enabled'];
    if (
      consumptionEnabled !== undefined &&
      typeof consumptionEnabled !== 'boolean'
    ) {
      throw new Error('memory.consumption.enabled must be boolean');
    }
    const maxTokens = rawConsumption['maxTokens'];
    if (maxTokens !== undefined &&
        (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0)) {
      throw new Error('memory.consumption.maxTokens must be a positive integer');
    }
    const overflow = rawConsumption['overflow'];
    if (overflow !== undefined && overflow !== 'truncate' && overflow !== 'fail_query') {
      throw new Error('memory.consumption.overflow is invalid');
    }
    const failureMode = rawConsumption['failureMode'];
    if (failureMode !== undefined && failureMode !== 'best_effort' && failureMode !== 'fail_query') {
      throw new Error('memory.consumption.failureMode is invalid');
    }
    consumption = {
      enabled: consumptionEnabled ?? true,
      files: parseConsumptionFiles(rawConsumption['files']),
      maxTokens,
      overflow,
      failureMode,
    };
  }

  return {
    requester: 'sdk',
    mode,
    ...(projectScope !== undefined ? { projectScope } : {}),
    ...(userScope !== undefined ? { userScope } : {}),
    generation,
    consumption,
  };
}

// 【補足】メモリルートへのファイルアクセスを許可する権限ルールを作る。
// read-write のルートには Read と Edit、read のルートには Read だけを、セッション単位（destination: 'session'）で許可する。
// これにより、エージェントがメモリを読み書きするたびに承認ダイアログが出ないようにする。
// ルールのパターンは directoryPermissionPattern() により "/<絶対パス>/**" 形式（配下すべて）になる。
export function buildSdkMemoryPermissionUpdates(
  roots: readonly SdkMemoryRoot[],
): PermissionUpdate[] {
  const rules = roots.flatMap((root) => {
    const ruleContent = directoryPermissionPattern(root.path);
    return root.access === 'read-write'
      ? [
          { toolName: 'Read', ruleContent },
          { toolName: 'Edit', ruleContent },
        ]
      : [{ toolName: 'Read', ruleContent }];
  });
  return rules.length === 0
    ? []
    : [{ type: 'addRules', destination: 'session', behavior: 'allow', rules }];
}

// 【補足】メモリルートを使える状態にする。read-write のルートはディレクトリを作成（mkdir -p 相当）し、
// その後すべてのルートのパスを realpath（シンボリックリンク解決済みの実パス）に置き換える。
// 実パスにするのは、権限ルールのパス一致がリンク経由のパスで外れないようにするため【推測】。
// Promise.all で全ルートを並行処理する。読み取り専用ルートが存在しなければ realpath が例外を投げる。
export async function prepareSdkMemoryRoots(
  roots: readonly SdkMemoryRoot[],
): Promise<SdkMemoryRoot[]> {
  await Promise.all(
    roots
      .filter((root) => root.access === 'read-write')
      .map((root) => fs.mkdir(root.path, { recursive: true })),
  );
  return Promise.all(
    roots.map(async (root) => ({
      ...root,
      path: await fs.realpath(root.path),
    })),
  );
}

// 【補足】推定トークン数が maxTokens 以下に収まる最長の先頭部分を、二分探索で求めて返す。
// Array.from(content) で「文字（コードポイント）単位」に分割しているので、絵文字などのサロゲートペアを途中で切らない。
function truncateToTokens(content: string, maxTokens: number): string {
  const characters = Array.from(content);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(characters.slice(0, mid).join('')) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return characters.slice(0, low).join('');
}

// 【補足】consumption.files を順に読み込み、モデルに渡すコンテキストテキストを組み立てる。
// 各ファイルについて:
//   1. 内容と更新時刻を並行して読む（Promise.all）
//   2. 残りトークン予算（remaining）を超えるなら、overflow が fail_query ならそのファイルを failed として fatalError を設定、
//      truncate（既定）なら予算いっぱいまで切り詰めて追加し、予算を 0 にする（以降のファイルは実質切り詰め 0 文字）
//   3. 収まるなら全文を追加し、予算から差し引く
//   4. 読み込みに失敗したら missing（ENOENT）/ failed を記録し、必須ファイルかつ fail_query なら fatalError を設定
// 出力テキストは "# Persistent memory" 見出しの下に、ファイルごとに "## <id>" + パス + 本文を並べた Markdown。
// 全体の status: fatalError があるか全滅なら failed、一部失敗か切り詰めがあれば partial、それ以外は success。
export async function loadSdkMemoryConsumption(
  config: NonNullable<SdkMemoryConfig['consumption']>,
): Promise<LoadedSdkMemoryConsumption> {
  const details: SdkMemoryConsumptionResult['files'] = [];
  const rendered: string[] = [];
  const fileStates: SdkMemoryConsumptionFileState[] = [];
  let remaining = config.maxTokens ?? Number.POSITIVE_INFINITY;
  let fatalError: string | undefined;

  for (const file of config.files ?? []) {
    try {
      const [content, stats] = await Promise.all([
        fs.readFile(file.path, 'utf8'),
        fs.stat(file.path),
      ]);
      const estimatedTokens = Math.ceil(estimateTextTokens(content));
      if (estimatedTokens > remaining) {
        if ((config.overflow ?? 'truncate') === 'fail_query') {
          const error = `memory consumption exceeds maxTokens at ${file.path}`;
          details.push({
            id: file.id,
            path: file.path,
            status: 'failed',
            error,
          });
          fatalError = error;
          continue;
        }
        const truncated = truncateToTokens(content, Math.max(0, remaining));
        fileStates.push({
          filePath: file.path,
          content,
          timestamp: Math.floor(stats.mtimeMs),
          isPartialView: true,
        });
        details.push({
          id: file.id,
          path: file.path,
          status: 'truncated',
        });
        rendered.push(`## ${file.id}\nPath: ${file.path}\n\n${truncated}`);
        remaining = 0;
        continue;
      }
      fileStates.push({
        filePath: file.path,
        content,
        timestamp: Math.floor(stats.mtimeMs),
      });
      details.push({ id: file.id, path: file.path, status: 'loaded' });
      rendered.push(`## ${file.id}\nPath: ${file.path}\n\n${content}`);
      remaining -= estimatedTokens;
    } catch (error) {
      // 【補足】`error as X` は型アサーション（Java のキャストに似るが実行時チェックはない）。
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      const message = error instanceof Error ? error.message : String(error);
      details.push({
        id: file.id,
        path: file.path,
        status: missing ? 'missing' : 'failed',
        error: message,
      });
      if (missing) {
        fileStates.push({
          filePath: file.path,
          content: '',
          timestamp: 0,
          retainIfMissing: true,
        });
      }
      if (file.required && (config.failureMode ?? 'best_effort') === 'fail_query') {
        fatalError ??= `required memory file could not be loaded: ${file.path}`;
      }
    }
  }

  const loadedCount = details.filter(
    (file) => file.status === 'loaded' || file.status === 'truncated',
  ).length;
  const failedCount = details.length - loadedCount;
  // 【補足】演算子の優先順位により `fatalError || (loadedCount === 0 && failedCount > 0)` と解釈される。
  const status = fatalError || loadedCount === 0 && failedCount > 0
    ? 'failed'
    : failedCount > 0 || details.some((file) => file.status === 'truncated')
      ? 'partial'
      : 'success';

  return {
    context: rendered.length > 0
      ? { sdkMemory: `# Persistent memory\n\n${rendered.join('\n\n')}` }
      : undefined,
    result: { status, files: details },
    fileStates,
    fatalError,
  };
}

// 【補足】native モードのメモリ読み込み状態を、custom モードと同じ SdkMemoryConsumptionResult 形式に変換する。
// id にはスコープ名（project / user など【推測】）を使う。`as const` はリテラル型として扱わせる指定で、
// これが無いと 'failed' が string 型に広がり、ユニオン型の status に代入できない。
// 全体の status: ファイルが 1 件以上あって使えるものが 0 なら failed、欠落・切り詰めがあれば partial、それ以外は success。
export function buildNativeSdkMemoryConsumptionResult(
  states: readonly NativeMemoryIndexFileState[],
): SdkMemoryConsumptionResult {
  const files: SdkMemoryConsumptionResult['files'] = states.map((state) => {
    if (state.loadError) {
      return {
        id: state.scope,
        path: state.indexPath,
        status: 'failed' as const,
        error: state.loadError,
      };
    }
    if (state.retainIfMissing) {
      return {
        id: state.scope,
        path: state.indexPath,
        status: 'missing' as const,
      };
    }
    return {
      id: state.scope,
      path: state.indexPath,
      status: state.isPartialView ? ('truncated' as const) : ('loaded' as const),
    };
  });
  const availableCount = files.filter(
    (file) => file.status === 'loaded' || file.status === 'truncated',
  ).length;
  const hasIncompleteFile = files.some(
    (file) => file.status === 'missing' || file.status === 'truncated',
  );
  const status =
    files.length > 0 && availableCount === 0
      ? 'failed'
      : hasIncompleteFile
        ? 'partial'
        : 'success';
  return { status, files };
}

// 【補足】custom モードでエージェントにメモリ生成を指示するシステムプロンプト断片を組み立てる。
// SDK が渡した指示文（prompt）と、使ってよいルートの一覧（id・パス・アクセス種別・目次ファイル）を並べ、
// 「これらのルート以外に永続メモリを書かないこと」「ルートの親ディレクトリへのアクセス権は無い」と明記する。
// 【補足】ここで組み立てる文字列はモデルへのプロンプトそのものなので、文言の変更は挙動に影響する。
export function buildSdkMemoryPrompt(
  prompt: string,
  roots: readonly SdkMemoryRoot[],
): string {
  return [
    '# auto memory',
    '',
    '## SDK-provided generation instructions',
    '',
    prompt,
    '',
    '## SDK-controlled memory roots',
    '',
    ...roots.map((root) =>
      `- ${root.id}: ${root.path} (${root.access}${
        root.indexFile ? `; index: ${root.indexFile}` : ''
      })`,
    ),
    '',
    'Use only these roots for persistent memory. A root never grants access to its parent.',
  ].join('\n');
}

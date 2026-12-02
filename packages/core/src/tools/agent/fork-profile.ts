/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォークサブエージェント（fork subagent）用の「フォークプロファイル」を
// 読み込み・検証する。プロファイルは <projectRoot>/.qwen/fork-profiles/<name>.md に置かれる
// YAML フロントマター（frontmatter）だけの Markdown ファイルで、子エージェントに許可するツール一覧
// （tools）と、プロンプトへ添える短いヒント（promptHint）を定義する。
// 主な呼び出し元: packages/core/src/tools/agent/agent.ts の AgentTool.createInvocation()
// （build() の過程で呼ばれ、loadForkProfile を使う）と AgentTool.validateToolParams()
// （validateForkProfileName を使う）。ツール一覧の検証は fork-subagent.ts の
// validateForkToolList() に委譲している。
// プロジェクト内ファイルという「信頼しきれない入力」を扱うため、パス逸脱・サイズ・形式を厳しく検査する。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseDocument } from 'yaml';
import { QWEN_DIR } from '../../config/storage.js';
import { normalizeContent } from '../../utils/textUtils.js';
import { validateForkToolList } from './fork-subagent.js';

// 【補足】.qwen/ 配下のプロファイル格納ディレクトリ名。
const FORK_PROFILE_DIR = 'fork-profiles';
// 【補足】名前に使える文字: Unicode の文字（\p{L}）・数字（\p{N}）・_・-。
// `u` フラグは Unicode プロパティエスケープを有効にする（Java の Pattern.UNICODE_CHARACTER_CLASS に近い）。
const FORK_PROFILE_NAME_PATTERN = /^[\p{L}\p{N}_-]+$/u;
// 【補足】巨大ファイルの読み込みを防ぐ上限（64 KiB）と、promptHint の最大文字数。
const MAX_FORK_PROFILE_BYTES = 64 * 1024;
const MAX_FORK_PROFILE_PROMPT_HINT_CHARS = 200;

// 【補足】読み込み済みプロファイル。readonly で不変（immutable）を型レベルで表し、
// 実体も loadForkProfile() の末尾で Object.freeze() される。
// `promptHint?` は省略可能プロパティ（値が無い場合はキー自体が存在しない）。
export interface ForkProfile {
  readonly name: string;
  readonly tools: readonly string[];
  readonly promptHint?: string;
}

// 【補足】プロファイル名を検証し、問題があればエラーメッセージ文字列、問題なければ undefined を返す。
// 引数を unknown 型で受けるのは、LLM から渡されるツール引数（実行時に型保証がない値）も検証するため。
// 返すメッセージは呼び出し側で "Fork profile name ..." のように文に埋め込まれる。
// 名前はそのままファイル名になるので、パス区切りや ".." を含められないこの検証が
// パストラバーサル（path traversal）対策の第一段階にもなっている。
export function validateForkProfileName(name: unknown): string | undefined {
  if (typeof name !== 'string' || name.trim() !== name || name.length === 0) {
    return 'must be a non-empty string without surrounding whitespace';
  }
  if (name.length < 2 || name.length > 50) {
    return 'must be between 2 and 50 characters';
  }
  if (
    !FORK_PROFILE_NAME_PATTERN.test(name) ||
    name.startsWith('-') ||
    name.startsWith('_') ||
    name.endsWith('-') ||
    name.endsWith('_')
  ) {
    return 'may contain only letters, numbers, hyphens, and underscores, without a leading or trailing separator';
  }
  return undefined;
}

// 【補足】candidate が directory 自身またはその配下にあるかを判定する。
// path.relative() の結果が ".." で始まる、または絶対パス（Windows の別ドライブ等）なら外側とみなす。
// "..foo" のような名前を誤検出しないよう、".." 単体と "..<sep>" 始まりだけを外側扱いにしている。
function isWithinDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

// 【補足】ファイル操作の例外を利用者向けのエラーに変換して投げ直す。
// 戻り値型 `never` は「必ず例外を投げて正常に戻らない」ことを表す。これにより呼び出し側の
// catch 節の後でも変数（resolvedProfilePath 等）が代入済みだと TypeScript が判断できる。
// ENOENT（ファイルが存在しない）だけは専用の「見つからない」メッセージにする。
function throwForkProfileReadError(
  error: unknown,
  requestedName: string,
  profilePath: string,
): never {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  ) {
    throw new Error(
      `Fork profile "${requestedName}" was not found at ${profilePath}.`,
    );
  }
  throw new Error(
    `Failed to read fork profile "${requestedName}": ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

// 【補足】指定名のフォークプロファイルを同期的に読み込み、検証済みの ForkProfile を返す。
// 不正な場合はすべて Error を投げる（エージェントツールの呼び出しはそこで失敗する）。
// 処理手順:
//   1. 名前を検証し、.qwen/fork-profiles/<name>.md のパスを組み立てる
//   2. realpath でシンボリックリンクを解決し、実体がプロファイルディレクトリ外なら拒否
//   3. 通常ファイルかつ 64 KiB 以下かを確認して読み込む
//   4. 改行を正規化し、YAML フロントマターのみ（本文なし）であることを確認
//   5. YAML を解析し、name がファイル名と一致・tools が妥当・promptHint が 200 文字以内かを検証
//   6. 凍結（freeze）したオブジェクトを返す
// 同期 I/O なのは、呼び出し元 agent.ts の Tool.build() が同期契約であるため（agent.ts 側のコメント参照）。
export function loadForkProfile(
  projectRoot: string,
  requestedName: string,
): ForkProfile {
  const nameError = validateForkProfileName(requestedName);
  if (nameError) {
    throw new Error(`Fork profile name ${nameError}.`);
  }

  const profilePath = path.join(
    projectRoot,
    QWEN_DIR,
    FORK_PROFILE_DIR,
    `${requestedName}.md`,
  );

  // 【補足】シンボリックリンク経由でプロジェクト外のファイルを読ませる攻撃を防ぐため、
  // プロジェクトルートとプロファイルの両方を実パス（realpath）に解決してから包含関係を比較する。
  let resolvedProjectRoot: string;
  let resolvedProfilePath: string;
  try {
    resolvedProjectRoot = fs.realpathSync(projectRoot);
    resolvedProfilePath = fs.realpathSync(profilePath);
  } catch (error) {
    throwForkProfileReadError(error, requestedName, profilePath);
  }

  const resolvedProfileDir = path.join(
    resolvedProjectRoot,
    QWEN_DIR,
    FORK_PROFILE_DIR,
  );
  if (!isWithinDirectory(resolvedProfileDir, resolvedProfilePath)) {
    throw new Error(
      `Invalid fork profile "${requestedName}": ${profilePath} resolves outside ${resolvedProfileDir}.`,
    );
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolvedProfilePath);
  } catch (error) {
    throwForkProfileReadError(error, requestedName, profilePath);
  }
  if (!stats.isFile()) {
    throw new Error(
      `Invalid fork profile "${requestedName}": ${profilePath} is not a regular file.`,
    );
  }
  if (stats.size > MAX_FORK_PROFILE_BYTES) {
    throw new Error(
      `Invalid fork profile "${requestedName}": file is larger than ${MAX_FORK_PROFILE_BYTES} bytes.`,
    );
  }

  let content: string;
  try {
    content = fs.readFileSync(resolvedProfilePath, 'utf8');
  } catch (error) {
    throwForkProfileReadError(error, requestedName, profilePath);
  }

  // 【補足】normalizeContent() で改行コード等を正規化した後、
  // "---\n<YAML>\n---" の形（後ろに任意の本文）にマッチさせる。match[1] が YAML、match[2] が本文。
  const normalizedContent = normalizeContent(content);
  const match = normalizedContent.match(
    /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/,
  );
  if (!match) {
    throw new Error(
      `Invalid fork profile "${requestedName}": missing YAML frontmatter.`,
    );
  }
  // 【補足】本文（フロントマター以降）に空白以外があれば拒否する。
  // 指示は promptHint に集約し、長文プロンプトの注入経路を作らない設計。
  if (match[2]?.trim()) {
    throw new Error(
      `Invalid fork profile "${requestedName}": Markdown body content is not supported; move profile guidance into frontmatter promptHint.`,
    );
  }

  // 【補足】schema: 'core' は YAML 1.2 の基本型のみを解釈するスキーマ。
  // 警告（warnings）も不正扱いにして、曖昧な YAML を受け付けない。
  const document = parseDocument(match[1], { schema: 'core' });
  if (document.errors.length > 0 || document.warnings.length > 0) {
    throw new Error(
      `Invalid fork profile "${requestedName}": malformed YAML frontmatter.`,
    );
  }

  let rawFrontmatter: unknown;
  try {
    rawFrontmatter = document.toJS();
  } catch {
    throw new Error(
      `Invalid fork profile "${requestedName}": malformed YAML frontmatter.`,
    );
  }
  if (
    rawFrontmatter === null ||
    typeof rawFrontmatter !== 'object' ||
    Array.isArray(rawFrontmatter)
  ) {
    throw new Error(
      `Invalid fork profile "${requestedName}": frontmatter must be a YAML mapping.`,
    );
  }
  // 【補足】プロトタイプを持たない（Object.create(null)）オブジェクトへコピーする。
  // YAML 中の "__proto__" や "constructor" といったキーでプロトタイプ由来の値を
  // 読んでしまう（prototype pollution 的な）事故を避けるため。
  const frontmatter = Object.assign(
    Object.create(null) as Record<string, unknown>,
    rawFrontmatter,
  );
  const profileName = frontmatter['name'];
  if (typeof profileName !== 'string' || profileName !== requestedName) {
    throw new Error(
      `Invalid fork profile "${requestedName}": frontmatter name must exactly match the filename.`,
    );
  }

  const tools = frontmatter['tools'];
  const toolsError = validateForkToolList(tools);
  if (toolsError) {
    throw new Error(
      `Invalid fork profile "${requestedName}": tools ${toolsError}.`,
    );
  }
  // 【補足】validateForkToolList() がエラーなしを返した時点で文字列配列であることが保証されるため、
  // ここで型アサーション（as）している。TypeScript はこの検証結果から型を自動では絞り込めない。
  const typedTools = tools as string[];

  const promptHint = frontmatter['promptHint'];
  if (promptHint !== undefined && typeof promptHint !== 'string') {
    throw new Error(
      `Invalid fork profile "${requestedName}": promptHint must be a string.`,
    );
  }
  const trimmedPromptHint =
    typeof promptHint === 'string' ? promptHint.trim() : undefined;
  if (
    trimmedPromptHint !== undefined &&
    trimmedPromptHint.length > MAX_FORK_PROFILE_PROMPT_HINT_CHARS
  ) {
    throw new Error(
      `Invalid fork profile "${requestedName}": promptHint must not exceed ${MAX_FORK_PROFILE_PROMPT_HINT_CHARS} characters.`,
    );
  }

  // 【補足】tools 配列もコピーして凍結し、呼び出し側による変更を防ぐ。
  // promptHint は空文字なら条件付きスプレッド（...(cond ? {...} : {})）でキーごと省略する。
  return Object.freeze({
    name: requestedName,
    tools: Object.freeze([...typedTools]),
    ...(trimmedPromptHint ? { promptHint: trimmedPromptHint } : {}),
  });
}

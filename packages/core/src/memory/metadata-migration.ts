/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  isMap,
  isNode,
  parseDocument,
  visit,
  type Document,
  type Node,
} from 'yaml';
import { deriveConfig, type Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { stringify as stringifyYaml } from '../utils/yaml-parser.js';
import {
  rebuildAutoMemoryIndexAtRoot,
  rebuildProjectMemoryIndexLocked,
  rebuildTeamAutoMemoryIndex,
  recoverProjectMemoryIndex,
} from './indexer.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getProjectAutoMemoryRoots,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryFile,
} from './trusted-memory-filesystem.js';
import {
  parseAutoMemoryTopicDocument,
  scanAutoMemorySnapshot,
  validateStructuredAutoMemoryDocument,
  type ScannedAutoMemoryDocument,
  type StructuredAutoMemoryValidation,
} from './structured-scan.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_TYPES,
  type AutoMemoryScope,
} from './types.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import { MEMORY_METADATA_ITEM_BOUNDS } from './prompt.js';
import {
  markProjectMemoryIndexPendingLocked,
  withProjectMemoryCommit,
} from './project-commit.js';

// 【補足】このファイルの役割: 自動メモリのトピックファイル（*.md）のうち、構造化メタデータ
// （YAML frontmatter の name / description / type / category / keywords / usage_scenarios）が
// 欠けている・不正な「旧形式（legacy）」ファイルを、LLM エージェント（runForkedAgent）に
// メタデータを生成させて補完し、構造化形式へ移行する。
// - scanMemoryMetadataCorpusStatus(): 全層（project / user / team）を走査し、旧形式が残っているか
//   （ready）を報告する。packages/core/src/config/config.ts から呼ばれ、リコールを構造化モードへ
//   切り替えてよいかの判定に使われる。
// - runMemoryMetadataMigration(): 1 回の実行で最大 10 ファイル / 本文 40,000 文字まで移行する。
//   packages/core/src/memory/manager.ts のバックグラウンドタスクから呼ばれる。
// 書き込みは、生成時点から内容が変わっていないこと（sha256 ハッシュ比較）を確認してから行い、
// ユーザーが手で書いた YAML のコメント・アンカー・キー順などを壊さないよう CST 単位で差し込む。

const debugLogger = createDebugLogger('AUTO_MEMORY_MIGRATION');

// 【補足】1 回の移行実行あたりの上限（LLM 呼び出し回数とトークン消費を抑えるため）。
const MAX_FILES_PER_RUN = 10;
const MAX_BODY_CHARS_PER_RUN = 40_000;

export type MetadataMigrationScope = AutoMemoryScope;

// 【補足】移行対象のファイル 1 件。sourceHash は走査時点の内容の sha256 で、コミット直前に
// 内容が変わっていないか（他の書き込みと競合していないか）を確かめるのに使う。
// bodyChars は frontmatter を除いた本文の文字数（実行あたりの上限計算用）。
export interface MemoryMetadataMigrationCandidate {
  scope: AutoMemoryScope;
  root: string;
  filePath: string;
  relativePath: string;
  content: string;
  sourceHash: string;
  bodyChars: number;
}

// 【補足】コーパス（全メモリファイル）の移行状況。ready=true は旧形式が 0 件かつ全ディレクトリを
// 読めたこと。revision は全ファイルの内容ハッシュから作る版数で、内容が変われば変わる。
export interface MemoryMetadataCorpusStatus {
  ready: boolean;
  revision: string;
  files: number;
  legacyFiles: number;
  legacyByScope: Record<AutoMemoryScope, number>;
}

// 【補足】エージェントが返す（べき）メタデータの JSON 形。relativePath / sourceHash は
// どのファイルのどの版に対する回答かを照合するためにエコーバックさせる。
export interface GeneratedMemoryMetadata {
  relativePath: string;
  sourceHash: string;
  name: string;
  description: string;
  type: string;
  category: string;
  keywords: string[];
  usage_scenarios: string[];
}

// 【補足】移行 1 回分の集計結果（テレメトリやログ用）。
interface MemoryMetadataMigrationResult {
  filesScanned: number;
  legacyFiles: number;
  remainingLegacyFiles: number;
  attempted: number;
  committed: number;
  conflicts: number;
  failed: number;
  agentDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  indexRebuildError?: string;
}

interface GeneratedMemoryMetadataWithUsage {
  metadata: GeneratedMemoryMetadata;
  durationMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

// 【補足】メタデータ生成関数の型。既定は generateMemoryMetadataWithAgent だが、テストでは
// params.generateMetadata で差し替えられる（依存注入）。戻り値は使用量付き/無しのユニオン型。
type GenerateMetadata = (
  config: Config,
  candidate: MemoryMetadataMigrationCandidate,
  vocabulary: string,
  abortSignal?: AbortSignal,
  /** Frontmatter fields whose previous generated values failed validation. （前回生成した値が検証に失敗した frontmatter フィールド） */
  validationFeedback?: readonly string[],
) => Promise<GeneratedMemoryMetadata | GeneratedMemoryMetadataWithUsage>;

interface FrontmatterParts {
  frontmatter: string;
  suffix: string;
  lineEnding: '\n' | '\r\n';
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// 【補足】ファイル内容を frontmatter（`---` と `---` の間の YAML 文字列）と、それ以降（suffix）に
// 分割する。改行コード（LF / CRLF）も保持する。frontmatter として扱える形でなければ、frontmatter=''、
// suffix=「改行 + 内容全体」として返す（後で新しい frontmatter を先頭に付けるため）。
function splitFrontmatter(filePath: string, content: string): FrontmatterParts {
  const match = content.match(/^---(\r?\n)([\s\S]*?)(\r?\n---)([\s\S]*)$/);
  const document = match ? parseDocument(match[2], { schema: 'core' }) : null;
  if (
    match &&
    (parseAutoMemoryTopicDocument(filePath, content) !== null ||
      // The same predicate validateStructuredAutoMemoryDocument uses to
      // classify a head as splicable rather than frontmatter-malformed
      // (scan.ts): the two must agree exactly, or a candidate whose keys all
      // parse to null is spliced as if it had no frontmatter and the
      // original block lands inside the body.
      // （validateStructuredAutoMemoryDocument が、先頭ブロックを「frontmatter 不正」ではなく
      // 「差し込み可能」と分類する際に使うのと同じ判定（scan.ts）。両者は厳密に一致しなければ
      // ならない。さもないと、キーがすべて null にパースされる候補が frontmatter 無しとして
      // 差し込まれ、元のブロックが本文の中に残ってしまう。）
      (document?.errors.length === 0 && isMap(document.contents)))
  ) {
    return {
      frontmatter: match[2],
      suffix: match[4],
      lineEnding: match[1] === '\r\n' ? '\r\n' : '\n',
    };
  }
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  return {
    frontmatter: '',
    suffix: `${lineEnding}${content}`,
    lineEnding,
  };
}

// 【補足】メモリルート配下の Markdown ファイルを信頼境界内で列挙する（MEMORY.md を除く）。
// pinned/ 配下（ユーザーが固定したメモリ）は移行対象外なので除外する（大文字小文字は無視）。
async function listMemoryFiles(
  root: string,
  onUnreadableDir?: (relativeDir: string) => void,
  owner?: ProjectMemoryOwner,
) {
  return (
    await listTrustedMemoryMarkdownFiles(
      root,
      getMemoryRootTrustedAnchor(root, owner),
      AUTO_MEMORY_INDEX_FILENAME,
      { onUnreadableDir },
    )
  ).filter(
    ({ relativePath }) =>
      relativePath.split('/')[0]?.toLowerCase() !==
      AUTO_MEMORY_PINNED_DIRNAME.toLowerCase(),
  );
}

// 【補足】1 つのルートを走査し、移行候補（構造化検証に失敗し、かつ frontmatter 自体は壊れていない
// ファイル）を返す。既に有効なファイルと、frontmatter が壊れていて移行できないファイルは除外。
export async function scanMemoryMetadataMigrationCandidates(
  root: string,
  scope: AutoMemoryScope,
  abortSignal?: AbortSignal,
  owner?: ProjectMemoryOwner,
): Promise<MemoryMetadataMigrationCandidate[]> {
  const candidates: MemoryMetadataMigrationCandidate[] = [];
  for (const {
    relativePath,
    resolvedPath: trustedFile,
  } of await listMemoryFiles(root, undefined, owner)) {
    // The scan reads every file in the corpus; let a shutdown cancel it
    // instead of holding the exit window hostage.
    // （走査はコーパス内の全ファイルを読むので、シャットダウン時には中断できるようにし、
    // 終了までの猶予時間を人質に取らないようにする。）
    abortSignal?.throwIfAborted();
    const filePath = path.join(root, relativePath);
    let content: string;
    try {
      content = await fs.readFile(trustedFile, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const validation = validateStructuredAutoMemoryDocument(content);
    if (
      validation.valid ||
      validation.missingOrInvalidFields.includes('frontmatter-malformed')
    ) {
      continue;
    }
    const parts = splitFrontmatter(filePath, content);
    candidates.push({
      scope,
      root,
      filePath,
      relativePath,
      content,
      sourceHash: hash(content),
      bodyChars: parts.suffix.length,
    });
  }
  return candidates;
}

// 【補足】移行対象となるプロジェクト層ルートの一覧（paths.ts の getProjectAutoMemoryRoots の薄いラッパー）。
export function getProjectMetadataMigrationRoots(
  projectRoot: string,
  trustedProject = true,
  owner?: ProjectMemoryOwner,
): string[] {
  return getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
}

// 【補足】project（＋信頼済みならリポジトリ内・インポート分）、user、team（有効かつ信頼済みのとき）の
// 全ルートを並列に走査し、旧形式ファイルの件数と revision を返す。
export async function scanMemoryMetadataCorpusStatus(params: {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  teamMemoryEnabled: boolean;
  trustedProject: boolean;
}): Promise<MemoryMetadataCorpusStatus> {
  const roots: Array<{ root: string; scope: AutoMemoryScope }> = [
    ...getProjectMetadataMigrationRoots(
      params.projectRoot,
      params.trustedProject,
      params.projectMemoryOwner,
    ).map((root) => ({ root, scope: 'project' as const })),
    { root: getUserAutoMemoryRoot(), scope: 'user' },
  ];
  if (params.teamMemoryEnabled && params.trustedProject) {
    roots.push({
      root: getTeamAutoMemoryRoot(params.projectRoot),
      scope: 'team',
    });
  }
  // An unreadable (EACCES) subdirectory is skipped by the walk, so its
  // legacy files are invisible here — the corpus must not report ready
  // (which would trigger the one-way legacy -> structured switch) while
  // part of it could not be scanned.
  // （読めない（EACCES）サブディレクトリは走査でスキップされるので、その中の旧形式ファイルは
  // ここからは見えない。一部を走査できなかったのに、コーパスが ready だと報告してはならない
  // （ready は旧形式 -> 構造化形式への一方向の切り替えを引き起こすため）。）
  let unreadableDirs = 0;
  const scannedRoots = await Promise.all(
    roots.map(async ({ root, scope }) => {
      const files = [];
      for (const { relativePath, resolvedPath } of await listMemoryFiles(
        root,
        () => {
          unreadableDirs += 1;
        },
        params.projectMemoryOwner,
      )) {
        let content: string;
        try {
          content = await fs.readFile(resolvedPath, 'utf-8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const validation = validateStructuredAutoMemoryDocument(content);
        files.push({
          scope,
          root,
          sourceHash: hash(`${relativePath}\0${content}`),
          // A frontmatter-malformed file is unmigratable (the candidate scan
          // excludes it) and invisible to recall either way; counting it as
          // legacy would pin the corpus to legacy mode forever.
          // （frontmatter が壊れたファイルは移行不能（候補の走査で除外される）で、いずれにせよ
          // リコールからも見えない。これを旧形式として数えると、コーパスが永遠に旧形式モードに
          // 固定されてしまう。）
          legacy:
            !validation.valid &&
            !validation.missingOrInvalidFields.includes(
              'frontmatter-malformed',
            ),
        });
      }
      return files;
    }),
  );
  const allFiles = scannedRoots.flat();
  const allCandidates = allFiles.filter((file) => file.legacy);
  const legacyByScope: Record<AutoMemoryScope, number> = {
    project: 0,
    user: 0,
    team: 0,
  };
  for (const candidate of allCandidates) {
    legacyByScope[candidate.scope] += 1;
  }
  const revision = hash(
    allFiles
      .map((file) => `${file.scope}\0${file.root}\0${file.sourceHash}`)
      .sort()
      .join('\0'),
  );
  return {
    ready: allCandidates.length === 0 && unreadableDirs === 0,
    revision,
    files: allFiles.length,
    legacyFiles: allCandidates.length,
    legacyByScope,
  };
}

// 【補足】移行処理が「所有する」（生成・上書きしてよい）frontmatter のキー。これ以外のキーは
// ユーザーのものとしてそのまま残す。`as const` で読み取り専用のリテラル型タプルにしている
// （要素の型が string ではなく 'name' | 'description' | ... になる）。
const OWNED_FRONTMATTER_KEYS = [
  'name',
  'description',
  'type',
  'category',
  'keywords',
  'usage_scenarios',
] as const;

interface MergedMetadata {
  content: string;
  validation: StructuredAutoMemoryValidation;
}

// 【補足】YAML のアンカー（`&name`）を持つノードが、文書内のどこかのエイリアス（`*name`）から
// 参照されているかを調べる。参照されているノードを置き換えるとエイリアス側の値も変わってしまう
// ため、その場合は移行を拒否する。visit はノードを巡回し、visit.BREAK で探索を打ち切る。
function isAnchorReferenced(document: Document, node: Node): boolean {
  let referenced = false;
  visit(document, {
    Alias: (_key, alias) => {
      if (alias.resolve(document) === node) {
        referenced = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return referenced;
}

// 【補足】生成されたメタデータを元ファイルに合成した新しい内容を作る（書き込みはしない）。
// - relativePath / sourceHash が候補と一致しなければ null（別ファイル/別版への回答）。
// - 既存 frontmatter が厳密な YAML として読めるなら、欠落・不正なキーだけを CST 上で差し替える。
//   参照されているアンカーを持つキーなら null。
// - frontmatter が無ければ、所有キーだけで新しい frontmatter を作る。
// - 緩いパーサーでしか読めない frontmatter なら null（ユーザーデータを書き換えないため）。
// 戻り値には合成結果と、その検証結果を含める。
function mergeMetadata(
  candidate: MemoryMetadataMigrationCandidate,
  metadata: GeneratedMemoryMetadata,
): MergedMetadata | null {
  if (
    metadata.relativePath !== candidate.relativePath ||
    metadata.sourceHash !== candidate.sourceHash
  ) {
    return null;
  }
  const parts = splitFrontmatter(candidate.filePath, candidate.content);
  let renderedYaml: string | undefined;
  if (parts.frontmatter.trim()) {
    // Splice the owned keys through the YAML CST so hand-maintained comments,
    // anchors, quoting, key order, and unknown fields survive untouched;
    // a parse -> stringify round-trip would rewrite the whole document.
    // （所有キーは YAML の CST（具象構文木）を通じて差し込み、手で管理されているコメント、アンカー、
    // 引用符の付け方、キーの順序、未知のフィールドを手付かずのまま残す。parse -> stringify の
    // 往復だと文書全体が書き換わってしまう。）
    const document = parseDocument(parts.frontmatter, { schema: 'core' });
    if (document.errors.length === 0) {
      try {
        const { missingOrInvalidFields } = validateStructuredAutoMemoryDocument(
          candidate.content,
        );
        for (const key of OWNED_FRONTMATTER_KEYS) {
          if (!missingOrInvalidFields.includes(key)) continue;
          const previous = document.get(key, true);
          if (
            isNode(previous) &&
            'anchor' in previous &&
            previous.anchor &&
            isAnchorReferenced(document, previous)
          ) {
            return null;
          }
          document.set(key, document.createNode(metadata[key]));
        }
        renderedYaml = document.toString();
      } catch {
        renderedYaml = undefined;
      }
    }
  }
  if (renderedYaml === undefined) {
    if (parts.frontmatter.trim()) {
      // Frontmatter only the lenient parser accepts (e.g. tab indentation):
      // rebuilding it from parseYaml's best-effort result would rewrite
      // comments, anchors, block scalars, and other non-owned fields into
      // wrong values. Refuse — the file stays byte-identical and is counted
      // as failed, never silently committed with rewritten user data.
      // （緩いパーサーだけが受け付ける frontmatter（例: タブによるインデント）。parseYaml の
      // ベストエフォートな結果から作り直すと、コメント、アンカー、ブロックスカラー、その他の
      // 所有外フィールドが誤った値に書き換わってしまう。拒否する — ファイルはバイト単位で同一のまま
      // 残り、失敗として数えられる。書き換えたユーザーデータを黙ってコミットすることは決してない。）
      return null;
    }
    const frontmatter: Record<string, unknown> = {};
    for (const key of OWNED_FRONTMATTER_KEYS) {
      frontmatter[key] = metadata[key];
    }
    renderedYaml = stringifyYaml(frontmatter);
  }
  const normalizedYaml = renderedYaml
    .trimEnd()
    .replaceAll('\n', parts.lineEnding);
  const merged = `---${parts.lineEnding}${normalizedYaml}${parts.lineEnding}---${parts.suffix}`;
  return {
    content: merged,
    validation: validateStructuredAutoMemoryDocument(merged),
  };
}

// 【補足】原子的書き込みの直前チェックで競合を検出したことを示す内部用の例外。
class MigrationConflictError extends Error {}

// 【補足】合成したメタデータをファイルにコミットする。戻り値:
//   'invalid'  : 合成できない、または合成結果が検証に通らない
//   'conflict' : canCommit() が false（フォルダ信頼が外れた等）、ファイルの実体が想定と違う、
//                あるいは走査後に内容が変わっていた（ハッシュ不一致）
//   'committed': 書き込み成功
// project スコープではコミットロック内で実行し、書き込み前にインデックス再構築保留を記録、
// 書き込み後に MEMORY.md を再構築する。atomicWriteFile の assertCanCommit で、rename 直前にも
// 同じ検証を行う（TOCTOU（チェックと使用の間の競合）対策）。
export async function commitMigratedMemoryMetadata(
  candidate: MemoryMetadataMigrationCandidate,
  metadata: GeneratedMemoryMetadata,
  canCommit: () => boolean = () => true,
  owner?: ProjectMemoryOwner,
): Promise<'committed' | 'conflict' | 'invalid'> {
  const merged = mergeMetadata(candidate, metadata);
  if (!merged || !merged.validation.valid) return 'invalid';
  const commit = async (): Promise<'committed' | 'conflict'> => {
    if (!canCommit()) return 'conflict';
    const trustedFile = await resolveTrustedMemoryFile(
      candidate.root,
      getMemoryRootTrustedAnchor(candidate.root, owner),
      candidate.relativePath,
    );
    if (
      !trustedFile ||
      (await fs.realpath(candidate.filePath).catch(() => undefined)) !==
        trustedFile
    ) {
      return 'conflict';
    }
    const current = await fs.readFile(trustedFile, 'utf-8').catch(() => null);
    if (current === null || hash(current) !== candidate.sourceHash) {
      return 'conflict';
    }
    if (candidate.scope === 'project') {
      await markProjectMemoryIndexPendingLocked(candidate.root, owner);
    }
    try {
      await atomicWriteFile(trustedFile, merged.content, {
        encoding: 'utf-8',
        noFollow: true,
        assertCanCommit: () => {
          if (!canCommit()) throw new MigrationConflictError();
          let latest: string;
          try {
            latest = fsSync.readFileSync(trustedFile, 'utf-8');
          } catch {
            throw new MigrationConflictError();
          }
          if (hash(latest) !== candidate.sourceHash) {
            throw new MigrationConflictError();
          }
        },
      });
    } catch (error) {
      if (error instanceof MigrationConflictError) return 'conflict';
      throw error;
    }
    if (candidate.scope === 'project') {
      try {
        await rebuildProjectMemoryIndexLocked(candidate.root, owner);
      } catch (error) {
        debugLogger.warn(
          'Topic metadata was saved but index repair is pending:',
          error,
        );
      }
    }
    return 'committed';
  };
  return candidate.scope === 'project'
    ? withProjectMemoryCommit(candidate.root, commit, owner)
    : commit();
}

// 【補足】エージェントの最終応答テキストを JSON として解釈する。```json ... ``` のコードフェンスで
// 囲まれていれば剥がしてからパースする。形の検証はせず型アサーション（as）のみなので、
// 実際の検証は後段の mergeMetadata / validateStructuredAutoMemoryDocument が担う。
function parseAgentMetadata(text: string | undefined): GeneratedMemoryMetadata {
  const trimmed = text?.trim() ?? '';
  const json = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    : trimmed;
  return JSON.parse(json) as GeneratedMemoryMetadata;
}

// 【補足】フォークしたエージェント（runForkedAgent、ツール無し・1 ターン）に、1 ファイル分の
// メタデータを JSON で生成させる。
// - システムプロンプト: 「JSON 1 つだけ返す」「既存の有効な値は変えず、欠落/不正なものだけ埋める」
//   「type / category は列挙値から選ぶ」「keywords は 2〜6 個、usage_scenarios は 1〜3 個」等。
// - タスクプロンプト: 対象ファイルのパス・ハッシュ、既存キーワードの語彙（vocabulary）、
//   前回の検証失敗フィールド（あれば）、そして <memory-file> タグで囲んだファイル内容。
// - deriveConfig で自動メモリ用プロンプトとユーザーメモリを空にし、余計な文脈を入れない。
// - suppressChatRecording でチャット記録（セッション履歴）には残さない。
async function generateMemoryMetadataWithAgent(
  config: Config,
  candidate: MemoryMetadataMigrationCandidate,
  vocabulary: string,
  abortSignal?: AbortSignal,
  validationFeedback?: readonly string[],
): Promise<GeneratedMemoryMetadataWithUsage> {
  const startedAt = Date.now();
  const agentConfig = deriveConfig(config, {
    getAutoMemoryPrompt: () => '',
    getUserMemory: () => '',
  });
  const result = await runForkedAgent({
    name: 'managed-memory-metadata-migrator',
    config: agentConfig,
    systemPrompt: [
      'Generate complete retrieval metadata for exactly one managed memory file.',
      'Return one JSON object only. Do not call tools or rewrite the body.',
      'Keep existing valid metadata unchanged; fill only missing or invalid fields.',
      `type must be one of: ${AUTO_MEMORY_TYPES.join(', ')}`,
      `category must be one of: ${AUTO_MEMORY_TREE_CATEGORIES.join(', ')}`,
      'Use 2-6 discriminative keywords or short phrases and 1-3 usage_scenarios.',
      MEMORY_METADATA_ITEM_BOUNDS,
    ].join('\n'),
    taskPrompt: [
      `relativePath: ${candidate.relativePath}`,
      `sourceHash: ${candidate.sourceHash}`,
      '',
      vocabulary,
      '',
      ...(validationFeedback?.length
        ? [
            `The previous metadata was rejected; fix these fields: ${validationFeedback.join(', ')}. ${MEMORY_METADATA_ITEM_BOUNDS}`,
            '',
          ]
        : []),
      'Return: {"relativePath","sourceHash","name","description","type","category","keywords","usage_scenarios"}',
      '',
      '<memory-file>',
      candidate.content,
      '</memory-file>',
    ].join('\n'),
    maxTurns: 1,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? 10,
    tools: [],
    abortSignal,
    suppressChatRecording: true,
  });
  if (result.status !== 'completed') {
    // No cancelled arm: the caller only rethrows this on an aborted
    // signal, and the manager then logs a cancelled event without the
    // message, so the text would never reach anyone.
    // （キャンセル用の分岐は無い: 呼び出し側はシグナルが中断済みのときにしかこれを再送出せず、
    // その場合 manager はメッセージ無しでキャンセルイベントをログに残すので、この文言が誰かに
    // 届くことはない。）
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        'Metadata migration agent failed',
      ),
    );
  }
  return {
    metadata: parseAgentMetadata(result.finalText),
    durationMs: Date.now() - startedAt,
    usage: result.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  };
}

// 【補足】移行の本体。手順:
//   1. 各ルートの MEMORY.md がシンボリックリンクなら拒否（例外）。
//   2. 全ファイル数と移行候補を走査する。
//   3. 候補があれば、キーワード語彙を作るために同じスコープのコーパスを走査する（無ければ省略）。
//   4. 候補ごとに（最大 10 件・本文 40,000 文字まで）:
//      a. 生成メタデータでは直せない拒否条件（YAML エラー、参照されたアンカー）なら failed。
//      b. エージェントでメタデータを生成。合成結果が検証に失敗したら、失敗フィールドを伝えて 1 回だけ再生成。
//      c. commitMigratedMemoryMetadata でコミット。成功したら語彙コーパスに反映する。
//      中断（AbortSignal）時は、それまでにコミットしたルートのインデックスを再構築してから例外を投げる。
//   5. 全ルートのインデックスを再構築し、残りの旧形式ファイル数を再計測して返す。
// canCommit: project / team スコープでは、開始時に信頼済みだったフォルダが途中で未信頼に
// なったらコミットを止める。
export async function runMemoryMetadataMigration(params: {
  config: Config;
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  root?: string;
  roots?: readonly string[];
  scope: MetadataMigrationScope;
  abortSignal?: AbortSignal;
  generateMetadata?: GenerateMetadata;
}): Promise<MemoryMetadataMigrationResult> {
  const owner =
    params.projectMemoryOwner ?? params.config.getProjectMemoryOwner?.();
  const generateMetadata =
    params.generateMetadata ?? generateMemoryMetadataWithAgent;
  const result: MemoryMetadataMigrationResult = {
    filesScanned: 0,
    legacyFiles: 0,
    remainingLegacyFiles: 0,
    attempted: 0,
    committed: 0,
    conflicts: 0,
    failed: 0,
    agentDurationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  let bodyChars = 0;
  const roots = params.roots ?? (params.root ? [params.root] : []);
  await Promise.all(
    roots.map(async (root) => {
      const indexPath = path.join(root, AUTO_MEMORY_INDEX_FILENAME);
      const stats = await fs.lstat(indexPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;
        throw error;
      });
      if (stats?.isSymbolicLink()) {
        throw new Error(
          `Refusing metadata migration while ${indexPath} is a symlink`,
        );
      }
    }),
  );
  result.filesScanned = (
    await Promise.all(
      roots.map((root) => listMemoryFiles(root, undefined, owner)),
    )
  ).reduce((count, files) => count + files.length, 0);
  const initialCandidates = (
    await Promise.all(
      roots.map((root) =>
        scanMemoryMetadataMigrationCandidates(
          root,
          params.scope,
          params.abortSignal,
          owner,
        ),
      ),
    )
  ).flat();
  result.legacyFiles = initialCandidates.length;
  result.remainingLegacyFiles = result.legacyFiles;
  const candidates = initialCandidates;
  // The vocabulary corpus is only rendered inside the candidate loop; a
  // no-op run (the steady state once a corpus is migrated) must not pay
  // for a full-corpus scan.
  // （語彙コーパスは候補のループ内でしか描画されない。何もしない実行（コーパスの移行が済んだ後の
  // 定常状態）で、コーパス全体の走査コストを払ってはならない。）
  const docs: ScannedAutoMemoryDocument[] =
    candidates.length === 0
      ? []
      : params.scope === 'project'
        ? (
            await scanAutoMemorySnapshot(params.projectRoot, {
              scopes: ['project'],
              projectMemoryOwner: owner,
              trustedProject: params.config.isTrustedFolder?.() ?? false,
              uncapped: true,
            })
          ).docs
        : params.scope === 'user'
          ? (
              await scanAutoMemorySnapshot(params.projectRoot, {
                scopes: ['user'],
                uncapped: true,
              })
            ).docs
          : (
              await scanAutoMemorySnapshot(params.projectRoot, {
                scopes: ['team'],
                teamMemoryEnabled: true,
                trustedProject: true,
                uncapped: true,
              })
            ).docs;
  const committedRoots = new Set<string>();
  const trustMustRemain =
    params.scope !== 'user' && (params.config.isTrustedFolder?.() ?? true);
  const canCommit = () =>
    !trustMustRemain || (params.config.isTrustedFolder?.() ?? true);
  const rebuildIndexes = async (
    indexRoots: readonly string[],
  ): Promise<void> => {
    if (!canCommit() || indexRoots.length === 0) return;
    if (params.scope === 'team') {
      await rebuildTeamAutoMemoryIndex(params.projectRoot);
    } else if (params.scope === 'project') {
      await Promise.all(
        indexRoots.map((root) => recoverProjectMemoryIndex(root, owner)),
      );
    } else {
      await Promise.all(
        indexRoots.map((root) =>
          rebuildAutoMemoryIndexAtRoot(root, params.scope),
        ),
      );
    }
  };

  for (const candidate of candidates) {
    if (result.attempted >= MAX_FILES_PER_RUN) break;
    if (params.abortSignal?.aborted) {
      await rebuildIndexes([...committedRoots]);
      throw new DOMException('Metadata migration aborted.', 'AbortError');
    }
    const parts = splitFrontmatter(candidate.filePath, candidate.content);
    if (parts.frontmatter.trim()) {
      const document = parseDocument(parts.frontmatter, { schema: 'core' });
      const { missingOrInvalidFields } = validateStructuredAutoMemoryDocument(
        candidate.content,
      );
      // These refusals cannot be repaired by generated metadata; do not spend
      // model calls or starve later candidates on them.
      // （これらの拒否理由は生成メタデータでは修復できない。モデル呼び出しを費やしたり、
      // 後続の候補の処理枠を食いつぶしたりしないようにする。）
      if (
        document.errors.length ||
        OWNED_FRONTMATTER_KEYS.some((key) => {
          if (!missingOrInvalidFields.includes(key)) return false;
          const node = document.get(key, true);
          return (
            isNode(node) &&
            'anchor' in node &&
            !!node.anchor &&
            isAnchorReferenced(document, node)
          );
        })
      ) {
        result.failed += 1;
        continue;
      }
    }
    if (
      result.attempted > 0 &&
      bodyChars + candidate.bodyChars > MAX_BODY_CHARS_PER_RUN
    ) {
      continue;
    }
    result.attempted += 1;
    const remainingBodyChars = MAX_BODY_CHARS_PER_RUN - bodyChars;
    bodyChars += Math.min(candidate.bodyChars, remainingBodyChars);

    try {
      const vocabulary = renderWriterKeywordVocabularySnapshot(docs, {
        scopes: [params.scope],
      });
      const agentCandidate =
        candidate.bodyChars > remainingBodyChars
          ? {
              ...candidate,
              content: candidate.content.slice(0, remainingBodyChars),
              bodyChars: remainingBodyChars,
            }
          : candidate;
      const generate = async (
        validationFeedback?: readonly string[],
      ): Promise<GeneratedMemoryMetadata> => {
        const generated = await generateMetadata(
          params.config,
          agentCandidate,
          vocabulary,
          params.abortSignal,
          validationFeedback,
        );
        const generatedMetadata =
          'metadata' in generated ? generated.metadata : generated;
        if ('metadata' in generated) {
          result.agentDurationMs += generated.durationMs;
          result.inputTokens += generated.usage.inputTokens;
          result.outputTokens += generated.usage.outputTokens;
          result.totalTokens += generated.usage.totalTokens;
        }
        return generatedMetadata;
      };
      let metadata = await generate();
      const merged = mergeMetadata(candidate, metadata);
      if (merged && !merged.validation.valid) {
        // Tell the writer which fields failed instead of silently counting the
        // file as failed; one informed retry fixes bound violations the prompt
        // contract could not prevent.
        // （ファイルを黙って失敗扱いにする代わりに、どのフィールドが失敗したかを書き手（エージェント）に
        // 伝える。情報付きの 1 回の再試行で、プロンプト上の約束では防げなかった上限違反を直せる。）
        metadata = await generate(merged.validation.missingOrInvalidFields);
      }
      const status = await commitMigratedMemoryMetadata(
        candidate,
        metadata,
        canCommit,
        owner,
      );
      if (status === 'committed') {
        result.committed += 1;
        committedRoots.add(candidate.root);
        try {
          const content = await fs.readFile(candidate.filePath, 'utf-8');
          // The committed doc re-enters the vocabulary corpus: give it its
          // real mtime so the recency-sorted budget keeps the term it just
          // established instead of ranking the newest file as the oldest.
          // （コミットした文書は語彙コーパスに再投入される: 実際の mtime を与えることで、
          // 新しさ順に並べた予算内で、今確立したばかりの用語が残るようにする（最新のファイルを
          // 最古として扱ってしまわないように）。）
          const stats = await fs.stat(candidate.filePath);
          const migratedDoc = parseAutoMemoryTopicDocument(
            candidate.filePath,
            content,
            stats.mtimeMs,
            candidate.relativePath,
            params.scope,
          );
          if (migratedDoc) {
            const existingIndex = docs.findIndex(
              (doc) => doc.filePath === candidate.filePath,
            );
            if (existingIndex >= 0) {
              docs[existingIndex] = migratedDoc;
            } else {
              docs.push(migratedDoc);
            }
          }
        } catch (error) {
          // The commit already succeeded; a file deleted or replaced in the
          // instant before this re-read skips the vocabulary re-entry and
          // must not be double-counted as a failure.
          // （コミットは既に成功している。この再読み込みの直前にファイルが削除・置換された場合は、
          // 語彙への再投入をスキップするだけで、失敗として二重に数えてはならない。）
          debugLogger.error('Post-commit vocabulary re-entry failed:', error);
        }
      } else if (status === 'conflict') {
        result.conflicts += 1;
      } else {
        result.failed += 1;
      }
    } catch (error) {
      if (params.abortSignal?.aborted) {
        await rebuildIndexes([...committedRoots]);
        throw error;
      }
      result.failed += 1;
    }
  }
  // A previous run may have committed metadata before its index write failed.
  // （以前の実行が、インデックスの書き込みに失敗する前にメタデータをコミットしていた可能性がある。）
  // 【補足】そのため今回コミットが無くても、全ルートのインデックス再構築を試みる。
  try {
    await rebuildIndexes(roots);
  } catch (error) {
    debugLogger.error('Memory index rebuild failed:', error);
    result.indexRebuildError =
      error instanceof Error ? error.message : String(error);
  }
  result.remainingLegacyFiles = (
    await Promise.all(
      roots.map((root) =>
        scanMemoryMetadataMigrationCandidates(
          root,
          params.scope,
          undefined,
          owner,
        ),
      ),
    )
  ).reduce((count, candidates) => count + candidates.length, 0);
  return result;
}

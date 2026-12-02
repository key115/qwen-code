/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { deriveConfig, type Config } from '../config/config.js';
import { ToolNames } from '../tools/tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  runForkedAgent,
  type ForkedAgentResult,
} from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import {
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { buildManagedAutoMemoryPrompt } from './prompt.js';
import {
  readAutoMemoryIndex,
  readUserAutoMemoryIndex,
  ensureAutoMemoryScaffold,
  ensureUserAutoMemoryScaffold,
} from './store.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import {
  createMemoryScopedAgentConfig,
  isAllowedMemoryPath,
} from './memory-scoped-agent-config.js';
import {
  scanAutoMemoryTopicDocuments,
  scanUserAutoMemoryTopicDocuments,
  UnreadableProjectMemoryTopicError,
} from './structured-scan.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';

// 【補足】このファイルの役割: 「これを覚えて」という明示的な記憶依頼（/remember コマンドや
// manage_memory ツール）を処理する。2 通りの使われ方がある:
//   1. プロンプト生成のみ（buildManagedRememberPrompt / buildBareRememberPrompt）:
//      packages/cli/src/ui/commands/rememberCommand.ts が、メイン会話のエージェントへ
//      送るプロンプト文字列として使う。
//   2. 専用サブエージェントで実行（runManagedRememberByAgent）:
//      packages/core/src/tools/manage-memory.ts や packages/cli/src/acp-integration/acpAgent.ts から呼ばれ、
//      メモリディレクトリ内に権限を絞った「フォークしたエージェント（forked agent）」に書き込ませる。
// 書き込み後は MEMORY.md 索引を再構築し、スコープ逸脱や書き込みなしをエラーコード付きで報告する。

const debugLogger = createDebugLogger('AUTO_MEMORY_REMEMBER');

// 【補足】contextMode: 'workspace' は親セッションの文脈（ユーザーメモリ・フック等）を引き継ぐ。
// 'clean' は真っ新な状態（親セッションのメモリや履歴・フックを無効化）でエージェントを動かす。
export type WorkspaceRememberContextMode = 'workspace' | 'clean';
// 【補足】メモリの保存先スコープ。'user' はプロジェクト横断（~/.qwen/memories/）、
// 'project' はこのプロジェクト専用（~/.qwen/projects/<hash>/memory/）。
export type WorkspaceRememberScope = 'user' | 'project';
export type WorkspaceRememberTargetScope = WorkspaceRememberScope;

// 【補足】runManagedRememberByAgent の戻り値。filesTouched は書き込んだエントリファイル
// （MEMORY.md を除く）、touchedScopes は書き込みが発生したスコープ（重複なし・ソート済み）。
export interface ManagedRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: WorkspaceRememberScope[];
}

// 【補足】管理メモリ（managed auto-memory）向けの記憶依頼プロンプトを作る。
// options.scope 指定時は保存先ディレクトリを 1 つに限定し、もう一方の読み書きを禁止する文言を付ける。
// 未指定時はメモリ種別の `<scope>` に従ってユーザー/プロジェクトを選ばせる。
// wrapUserContent が true なら依頼内容を `<user-content>` タグで囲み、指示とデータを区別させる
// （【推測】プロンプトインジェクション対策）。projectRoot 未指定ならディレクトリのヒントは付けない。
export function buildManagedRememberPrompt(
  fact: string,
  projectRoot?: string,
  options: {
    wrapUserContent?: boolean;
    scope?: WorkspaceRememberTargetScope;
    projectMemoryOwner?: ProjectMemoryOwner;
  } = {},
): string {
  const trimmed = fact.trim();
  const projectDir = projectRoot
    ? getAutoMemoryRoot(projectRoot, options.projectMemoryOwner)
    : undefined;
  const userDir = getUserAutoMemoryRoot();
  const dirHint =
    projectDir === undefined
      ? ''
      : options.scope === 'project'
        ? ` Store this memory only in PROJECT memory at \`${projectDir}\`. This explicit project target overrides the memory type's default destination; do not read or write USER memory at \`${userDir}\`.`
        : options.scope === 'user'
          ? ` Store this memory only in USER memory at \`${userDir}\`. This explicit user target overrides the memory type's default destination; do not read or write PROJECT memory at \`${projectDir}\`.`
          : ` Choose the destination directory by the type's \`<scope>\`: USER memory at \`${userDir}\` for cross-project facts, PROJECT memory at \`${projectDir}\` for this-project-only facts.`;
  const content = options.wrapUserContent
    ? `<user-content>\n${trimmed}\n</user-content>`
    : trimmed;
  return `Please save the following to your memory system.${dirHint} Choose the most appropriate memory type (user, feedback, project, or reference) based on the content:\n\n${content}`;
}

// 【補足】管理メモリが使えない（--bare モード等）ときのプロンプト。
// エージェント自身のファイルツールでプロジェクトルートの QWEN.md 等に追記させる。
export function buildBareRememberPrompt(fact: string): string {
  return `Please save the following fact to memory (e.g. append to QWEN.md in the project root):\n\n${fact.trim()}`;
}

// 【補足】記憶用サブエージェントのシステムプロンプトに埋め込む「管理メモリのプロトコル説明 +
// 現在の MEMORY.md 索引 + キーワード語彙スナップショット」を組み立てる。
// scope に応じて構成が変わる:
//   - 'user'   : ユーザーメモリのみ（プロジェクト側は載せない）
//   - 'project': プロジェクトメモリのみ（ユーザー側セクション無し）
//   - 未指定   : 両方（ユーザー側はベストエフォート）
// ensure*Scaffold はメモリディレクトリや雛形ファイルが無ければ作成する（./store.ts）。
// 語彙スキャン失敗はログのみで空配列にフォールバックし、実行自体は失敗させない。
async function buildCleanMemorySystemPrompt(
  projectRoot: string,
  contextWindowSize: number,
  scope?: WorkspaceRememberTargetScope,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  if (scope === 'user') {
    await ensureUserAutoMemoryScaffold();
    // Render the user store as the sole tier: the run's permission boundary
    // denies project writes, so a project tier here would only steer the agent
    // into burning turns on denied writes. Mirrors how an explicit project
    // target omits the user section below.
    //
    // 日本語
    // ユーザーストアを唯一の階層として描画する。この実行の権限境界はプロジェクトへの書き込みを
    // 拒否するので、ここにプロジェクト階層を載せても、拒否される書き込みでエージェントが
    // ターンを浪費するよう誘導するだけになる。下で明示的なプロジェクト指定時にユーザー
    // セクションを省くのと対になる処理。
    return buildManagedAutoMemoryPrompt(
      getUserAutoMemoryRoot(),
      await readUserAutoMemoryIndex().catch(() => null),
      // （下 2 行の /* */ は引数名の注記: ユーザーセクション・チームセクションとも無し）
      /* userSection */ undefined,
      /* teamSection */ undefined,
      {
        keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(
          // The vocabulary is advisory prompt context: an unreadable user
          // root must not fail the run, but the failure is logged so a
          // silently empty vocabulary stays diagnosable.
          // （語彙は参考情報としてのプロンプト文脈にすぎない。ユーザールートが読めなくても実行を
          // 失敗させてはならないが、黙って語彙が空になった原因を後で調べられるよう失敗はログに残す。）
          await scanUserAutoMemoryTopicDocuments().catch((error) => {
            debugLogger.error('User memory vocabulary scan failed:', error);
            return [];
          }),
          { scopes: ['user'] },
        ),
      },
    );
  }

  await ensureAutoMemoryScaffold(projectRoot, undefined, owner);
  let userMemory:
    | { memoryDir: string; indexContent: string | null }
    | undefined;
  if (scope !== 'project') {
    try {
      await ensureUserAutoMemoryScaffold();
    } catch {
      // User-level memory remains best-effort for automatic scope selection.
      // （スコープ自動選択時、ユーザーレベルのメモリはベストエフォート扱いのままとする。）
    }
    userMemory = {
      memoryDir: getUserAutoMemoryRoot(),
      indexContent: await readUserAutoMemoryIndex().catch(() => null),
    };
  }
  // 【補足】索引読み込みと 2 種類の文書走査を Promise.all で並行実行し、
  // 結果を配列の分割代入（destructuring）で受け取る。
  const [projectIndex, projectDocs, userDocs] = await Promise.all([
    readAutoMemoryIndex(projectRoot, owner).catch((error) => {
      debugLogger.warn('Project memory index read failed:', error);
      return null;
    }),
    // The vocabulary is advisory prompt context on the project side too:
    // an unreadable project memory root must not fail the run either.
    // （プロジェクト側でも語彙は参考用のプロンプト文脈なので、プロジェクトメモリのルートが
    // 読めなくても実行を失敗させてはならない。）
    scanAutoMemoryTopicDocuments(projectRoot, owner).catch((error) => {
      debugLogger.error('Project memory vocabulary scan failed:', error);
      return [];
    }),
    scope === 'project'
      ? Promise.resolve([])
      : scanUserAutoMemoryTopicDocuments().catch((error) => {
          debugLogger.error('User memory vocabulary scan failed:', error);
          return [];
        }),
  ]);

  return buildManagedAutoMemoryPrompt(
    getAutoMemoryRoot(projectRoot, owner),
    projectIndex,
    userMemory,
    // （下の /* */ は引数名の注記: チームセクションは remember の対象外なので無し）
    /* teamSection */ undefined,
    {
      projectContextWindowSize: contextWindowSize,
      keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(
        [...userDocs, ...projectDocs],
        { scopes: scope === 'project' ? ['project'] : ['user', 'project'] },
      ),
    },
  );
}

// 【補足】記憶用サブエージェントのシステムプロンプト全文。行動ルール（必ず 1 件だけ書く、
// QWEN.md/AGENTS.md/MEMORY.md は触らない、pinned/ は変更禁止、会話履歴を参照しない、
// 終了時は完了可否だけ報告する 等）の後に、buildCleanMemorySystemPrompt の結果を連結する。
function buildRememberSystemPrompt(memoryPrompt: string): string {
  return [
    'You are saving one explicit durable memory for Qwen Code.',
    '',
    'Rules:',
    '- This is an explicit add request. You must use a write or edit tool to create or update a managed memory entry. If the content duplicates an existing entry, update that entry so the latest request wins.',
    '- If the supplied content supersedes a conflicting instruction in the selected memory scope, update that entry so the latest explicit request wins.',
    '- Save only information provided in the task prompt.',
    '- Use the managed auto-memory system only; do not write QWEN.md or AGENTS.md.',
    '- Do not create or edit MEMORY.md. The caller rebuilds memory indexes after the entry write succeeds.',
    '- Create or update exactly one managed memory entry, then stop.',
    '- Do not inspect or depend on any user-visible chat session history.',
    '- Use read/list/search/write/edit tools only inside the managed memory directories.',
    '- Never modify, overwrite, rename, or delete anything under `pinned/`: those records are user-curated and protected. If the request conflicts with one, write your entry as a separate record instead.',
    '- When finished, report only whether the memory update completed; do not quote or summarize memory content.',
    '',
    memoryPrompt,
  ].join('\n');
}

// 【補足】ユーザーから見えない（hidden）実行用の Config を派生させる。
// deriveConfig は元の Config の一部メソッドだけを上書きした派生オブジェクトを作る
// （Java でいうデコレーター/委譲に近い）。ここでは会話記録（chat recording）と
// トランスクリプトパスを無効化し、disableHooks 指定時はフックとメッセージバスも無効化する。
// `...(cond ? {...} : {})` は条件付きでプロパティを混ぜ込むスプレッドのイディオム。
function createHiddenRememberConfig(
  config: Config,
  options: { disableHooks?: boolean } = {},
): Config {
  return deriveConfig(config, {
    getChatRecordingService: () => undefined,
    getTranscriptPath: () => '',
    ...(options.disableHooks
      ? {
          getDisableAllHooks: () => true,
          getHookSystem: () => undefined,
          getMessageBus: () => undefined,
        }
      : {}),
  });
}

function uniqueSortedScopes(scopes: Iterable<WorkspaceRememberScope>) {
  return [...new Set(scopes)].sort();
}

// 【補足】書き込まれたファイル群をスコープ（project/user）に分類する。
// メモリ領域外のパスが 1 つでもあれば、code: 'remember_path_escape' 付きの Error を投げる
// （Object.assign で Error オブジェクトに code プロパティを後付けする JS の慣用句）。
// これはサンドボックス（権限境界）をすり抜けた書き込みの監査（audit）として機能する。
function classifyTouchedScopes(
  filesTouched: string[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): WorkspaceRememberScope[] {
  const scopes: WorkspaceRememberScope[] = [];
  for (const filePath of filesTouched) {
    if (!isAllowedMemoryPath(filePath, projectRoot, {}, owner)) {
      throw Object.assign(
        new Error(`Remember agent touched a non-memory path: ${filePath}`),
        { code: 'remember_path_escape' },
      );
    }
    if (
      isAllowedMemoryPath(
        filePath,
        projectRoot,
        { includeUserMemory: false },
        owner,
      )
    ) {
      scopes.push('project');
    } else {
      scopes.push('user');
    }
  }
  return uniqueSortedScopes(scopes);
}

/**
 * 【補足】明示的な記憶依頼を、メモリディレクトリに閉じ込めたサブエージェントで実行する。
 * 処理の流れ:
 *   1. 管理メモリが使えなければ code: 'managed_memory_unavailable' で失敗
 *   2. システムプロンプト（プロトコル + 索引 + 語彙）を構築
 *   3. Config を多段に派生: 自動メモリプロンプトの二重注入を防ぐ → 非表示化 →
 *      メモリパス限定の権限設定（createMemoryScopedAgentConfig）
 *   4. runForkedAgent で read_file / grep / write_file / edit のみ使えるエージェントを実行。
 *      MEMORY.md 以外への最初の書き込み成功で完了扱い（completeAfterFirstSuccessfulWrite）
 *   5. 結果を監査し、どの終了経路でも MEMORY.md 索引を再構築してから結果またはエラーを返す
 * エラーコード: remember_path_escape / remember_no_update / remember_scope_mismatch。
 * 呼び出し元（manage-memory.ts、acpAgent.ts）はこの code で分岐する。
 */
export async function runManagedRememberByAgent(params: {
  config: Config;
  projectRoot: string;
  content: string;
  contextMode: WorkspaceRememberContextMode;
  scope?: WorkspaceRememberTargetScope;
  abortSignal?: AbortSignal;
}): Promise<ManagedRememberResult> {
  if (!params.config.isManagedMemoryAvailable()) {
    throw Object.assign(new Error('Managed memory is unavailable'), {
      code: 'managed_memory_unavailable',
    });
  }

  const owner = params.config.getProjectMemoryOwner?.();
  const memoryPrompt = await buildCleanMemorySystemPrompt(
    params.projectRoot,
    params.config.getModelContextWindowSize(),
    params.scope,
    owner,
  );
  // The remember agent's system prompt already embeds the full managed
  // auto-memory protocol and MEMORY.md indexes (buildCleanMemorySystemPrompt;
  // the full protocol is the only path). AgentCore.buildChatSystemPrompt would otherwise
  // append config.getAutoMemoryPrompt() a second time, duplicating the entire
  // section — and in clean mode re-injecting parent-session memory into the
  // intended blank-slate agent. Zero it out for every mode so the section is
  // present exactly once, via the remember system prompt above.
  //
  // 日本語
  // remember エージェントのシステムプロンプトには、管理自動メモリのプロトコル全文と
  // MEMORY.md 索引が既に埋め込まれている（buildCleanMemorySystemPrompt。プロトコル全文版が
  // 唯一の経路）。そのままだと AgentCore.buildChatSystemPrompt が config.getAutoMemoryPrompt() を
  // もう一度追記してセクション全体が重複し、さらに clean モードでは、白紙状態のはずのエージェントに
  // 親セッションのメモリを再注入してしまう。そこで全モードでこれを空にし、上の remember 用
  // システムプロンプト経由でセクションがちょうど 1 回だけ含まれるようにする。
  const baseConfig = deriveConfig(params.config, {
    getAutoMemoryPrompt: () => '',
    ...(params.contextMode === 'clean' ? { getUserMemory: () => '' } : {}),
  });
  const hiddenConfig = createHiddenRememberConfig(baseConfig, {
    disableHooks: params.contextMode === 'clean',
  });
  const scopedConfig = createMemoryScopedAgentConfig(
    hiddenConfig,
    params.projectRoot,
    {
      bypassBaseAskForScopedPaths: true,
      includeProjectMemory: params.scope !== 'user',
      includeUserMemory: params.scope !== 'project',
      restrictReadsToMemoryPaths: true,
      // `pinned/` records are user-curated and declared read-only by the
      // extraction and dream planners, which both pass this. Remember is an
      // explicit write request whose rules steer the agent to update a
      // conflicting entry, and MEMORY.md — embedded in this agent's system
      // prompt — indexes pinned records like any other, so without this the
      // agent can be steered straight onto one and
      // `completeAfterFirstSuccessfulWrite` would report success over it.
      //
      // 日本語
      // `pinned/` のレコードはユーザーが手で管理するもので、抽出（extraction）と dream の
      // 両プランナーが読み取り専用と宣言している（どちらもこのオプションを渡す）。remember は
      // 明示的な書き込み依頼で、ルール上「衝突するエントリを更新する」ようエージェントを誘導する。
      // しかもこのエージェントのシステムプロンプトに埋め込まれた MEMORY.md は pinned レコードも
      // 他と同様に索引しているため、これが無いとエージェントがそのまま pinned レコードへ誘導され、
      // `completeAfterFirstSuccessfulWrite` がその上書きを成功として報告しかねない。
      protectPinnedMemory: true,
    },
    owner,
  );
  let result: ForkedAgentResult;
  try {
    // 【補足】maxTurns / maxTimeMinutes は設定が無ければ 6 ターン / 5 分。
    // clean モードでは extraHistory を空配列にし（preserveEmptyExtraHistory で空のまま保持）、
    // 親会話の履歴を一切引き継がない。suppressChatRecording で会話記録にも残さない。
    result = await runForkedAgent({
      name: 'managed-auto-memory-remember',
      config: scopedConfig,
      taskPrompt: buildManagedRememberPrompt(
        params.content,
        params.projectRoot,
        {
          wrapUserContent: true,
          ...(params.scope ? { scope: params.scope } : {}),
          projectMemoryOwner: owner,
        },
      ),
      systemPrompt: buildRememberSystemPrompt(memoryPrompt),
      maxTurns: params.config.getMemoryAgentMaxTurns() ?? 6,
      maxTimeMinutes: params.config.getMemoryAgentTimeoutMinutes() ?? 5,
      extraHistory: params.contextMode === 'clean' ? [] : undefined,
      preserveEmptyExtraHistory: params.contextMode === 'clean',
      tools: [
        ToolNames.READ_FILE,
        ToolNames.GREP,
        ToolNames.WRITE_FILE,
        ToolNames.EDIT,
      ],
      abortSignal: params.abortSignal,
      suppressChatRecording: true,
      completeAfterFirstSuccessfulWrite: (filePath) =>
        path.basename(filePath) !== 'MEMORY.md',
    });
  } catch (err) {
    // A rejection after a write (timeout abort mid model stream, any
    // mid-run throw) escapes the per-status repair below, and MEMORY.md
    // loads verbatim into every future session — rebuild every store
    // the agent could write to before surfacing the error.
    //
    // 日本語
    // 書き込み後の reject（モデルのストリーム途中でのタイムアウト中断や、実行中の任意の throw）は
    // 下のステータス別の修復処理を素通りしてしまう。MEMORY.md は今後のすべてのセッションに
    // そのまま読み込まれるので、エラーを表に出す前に、エージェントが書き込み得たすべての
    // ストアの索引を再構築しておく。
    await Promise.all([
      ...(params.scope !== 'user'
        ? [rebuildManagedAutoMemoryIndex(params.projectRoot, owner)]
        : []),
      ...(params.scope !== 'project' ? [rebuildUserAutoMemoryIndex()] : []),
    ]).catch((rebuildErr: unknown) => {
      debugLogger.error('Memory index rebuild failed:', rebuildErr);
    });
    throw err;
  }

  const filesWritten = result.filesWritten ?? [];
  const entryFilesWritten = filesWritten.filter(
    (filePath) => path.basename(filePath) !== 'MEMORY.md',
  );
  // Classify every successful write — MEMORY.md included — so a hand-written
  // index still triggers the rebuild that atomically regenerates it from the
  // entry files. MEMORY.md loads verbatim into every future session, so no
  // exit path may leave the agent's index write on disk unrepaired — failed
  // and cancelled runs included.
  // Classify per file rather than all-or-nothing: one unclassifiable path
  // must not void the repair of the classifiable ones it was reported
  // alongside. A mixed report is exactly the shape that leaves a
  // hand-written MEMORY.md on disk, so the escape is surfaced only after
  // every store it could be paired with has been rebuilt.
  //
  // 日本語
  // 成功した書き込みはすべて（MEMORY.md も含めて）分類する。こうすれば手書きされた索引でも、
  // エントリファイルから索引をアトミックに再生成する再構築が必ず走る。MEMORY.md は今後の
  // 全セッションにそのまま読み込まれるので、どの終了経路（失敗・キャンセルされた実行を含む）でも、
  // エージェントによる索引の書き込みを未修復のままディスクに残してはならない。
  // 分類は全か無か（all-or-nothing）ではなくファイル単位で行う。分類できないパスが 1 つあっても、
  // 一緒に報告された分類可能なパスの修復を無効にしてはならない。混在した報告こそ、手書きの
  // MEMORY.md がディスクに残る典型的な形なので、逸脱（escape）エラーは、それと対になり得る
  // すべてのストアを再構築した後でだけ表に出す。
  // 【補足】`(() => { ... })()` は即時実行関数（IIFE）。ブロック内の一時変数を外に漏らさずに
  // 複数の値を返すために使っている。`??=` は左辺が null/undefined のときだけ代入（最初のエラーを保持）。
  const { writtenScopes, escapeError } = (() => {
    const scopes: WorkspaceRememberScope[] = [];
    let firstEscape: unknown;
    for (const filePath of filesWritten) {
      try {
        scopes.push(
          ...classifyTouchedScopes([filePath], params.projectRoot, owner),
        );
      } catch (err) {
        firstEscape ??= err;
      }
    }
    return {
      writtenScopes: uniqueSortedScopes(scopes),
      escapeError: firstEscape,
    };
  })();
  // 【補足】書き込まれたスコープの索引を再構築する関数（各終了経路から呼ぶため関数化）。
  // プロジェクト側は「読めないトピックファイルがある」エラー（UnreadableProjectMemoryTopicError）
  // だけは警告に格下げし（保存自体は成功しているため）、それ以外は再 throw する。
  // ユーザー側は scope='user' 明示時のみ失敗を伝播し、自動選択時はログのみ。
  const rebuildWrittenScopes = () =>
    Promise.all([
      writtenScopes.includes('project')
        ? rebuildManagedAutoMemoryIndex(params.projectRoot, owner).catch(
            (error: unknown) => {
              if (!(error instanceof UnreadableProjectMemoryTopicError))
                throw error;
              debugLogger.warn(
                'Project memory saved, but the catalog is incomplete:',
                error,
              );
            },
          )
        : Promise.resolve(),
      writtenScopes.includes('user')
        ? params.scope === 'user'
          ? rebuildUserAutoMemoryIndex()
          : rebuildUserAutoMemoryIndex().catch((err: unknown) => {
              // Automatic scope selection keeps user memory best-effort.
              // （スコープ自動選択ではユーザーメモリはベストエフォートのまま。）
              debugLogger.error('User memory index rebuild failed:', err);
            })
        : Promise.resolve(),
    ]);
  if (escapeError !== undefined) {
    if (result.status === 'completed') {
      // The audit failed, but the memory-root writes reported alongside the
      // escape are real and their index is stale until rebuilt.
      // （監査は失敗したが、逸脱と一緒に報告されたメモリルート内の書き込みは実在し、
      // 再構築するまでその索引は古いままになる。）
      await rebuildWrittenScopes().catch((err: unknown) => {
        debugLogger.error('Memory index rebuild failed:', err);
      });
      throw escapeError;
    }
    // A failed or cancelled run surfaces its termination reason, not a
    // path-escape audit; the repair below still covers what could be
    // classified.
    // （失敗・キャンセルされた実行では、パス逸脱の監査結果ではなく終了理由を表に出す。
    // 分類できた分は下の修復処理で引き続きカバーされる。）
    debugLogger.error('Remember write audit failed:', escapeError);
  }
  if (result.status === 'failed' || result.status === 'cancelled') {
    // Best-effort: a rebuild failure must not mask the termination reason.
    // （ベストエフォート: 再構築の失敗で終了理由を覆い隠してはならない。）
    await rebuildWrittenScopes().catch((err: unknown) => {
      debugLogger.error('Memory index rebuild failed:', err);
    });
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        result.status === 'failed'
          ? 'Remember agent failed'
          : 'Remember agent cancelled',
      ),
    );
  }
  if (entryFilesWritten.length === 0) {
    debugLogger.warn('Remember agent completed without writing memory.', {
      filesTouched: result.filesTouched,
      finalTextLength: result.finalText?.length ?? 0,
    });
    // Best-effort, exactly as on the failed/cancelled paths above: the
    // coded error is what every caller branches on, and a rebuild rejection
    // here would replace it with an uncoded one — the guard would still have
    // fired, but nothing downstream could tell that it had.
    // （上の失敗/キャンセル経路と全く同じくベストエフォートにする。呼び出し元はすべて
    // コード付きエラーで分岐するので、ここで再構築の reject が起きるとコード無しのエラーに
    // 置き換わってしまう。ガード自体は発動していても、下流からはそれが判別できなくなる。）
    await rebuildWrittenScopes().catch((err: unknown) => {
      debugLogger.error('Memory index rebuild failed:', err);
    });
    throw Object.assign(new Error('Remember agent did not update any memory'), {
      code: 'remember_no_update',
    });
  }
  const touchedScopes = classifyTouchedScopes(
    entryFilesWritten,
    params.projectRoot,
    owner,
  );
  if (params.scope && touchedScopes.some((scope) => scope !== params.scope)) {
    // Same reason as the no-update guard: `remember_scope_mismatch` is the
    // signal the scope boundary was crossed, and a rebuild rejection must not
    // be able to stand in for it.
    // （書き込みなしガードと同じ理由: `remember_scope_mismatch` はスコープ境界を越えたことを
    // 示すシグナルであり、再構築の reject がそれに取って代わってはならない。）
    await rebuildWrittenScopes().catch((err: unknown) => {
      debugLogger.error('Memory index rebuild failed:', err);
    });
    throw Object.assign(
      new Error(
        `Remember agent wrote outside the requested ${params.scope} scope`,
      ),
      { code: 'remember_scope_mismatch' },
    );
  }

  // 【補足】ユーザーメモリを変更した場合は MemoryManager.recordUserMutation（./manager.ts）に記録する。
  // 変更記録の結果、整理が必要（pendingReason あり）と判断されれば User Dream（ユーザーメモリの
  // 統合・整理を行うバックグラウンド処理）がスケジュールされる。
  if (touchedScopes.includes('user')) {
    await params.config
      .getMemoryManager()
      .recordUserMutation(params.projectRoot, params.config);
  }
  await rebuildWrittenScopes();

  return {
    summary: 'Memory update completed.',
    filesTouched: entryFilesWritten,
    touchedScopes,
  };
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: メモリーインポートの「実行側」。ユーザーが選択したセクション
// （./source.ts の previewSource() で作ったもの）を、LLM で Qwen Code ネイティブ形式のメモリー文書に
// 変換し、ユーザー/プロジェクトのメモリールート配下 `imported/<セクションID>/` に書き込む。
// 呼び出し元: ./local.ts（CLI の --apply）と packages/cli/src/serve/memory-import.ts（daemon ルート）。
// 設計上の要点:
//   - タスク（バッチ）はランタイムディレクトリ（<runtime>/memory-import/batches/<owner>/<id>/）に
//     task.json / source.json / proposals.json として永続化され、プロセスが落ちても recover() で再開できる
//   - 冪等キー（idempotency key）からタスク ID を決めるので、同じキーの再送信は同じタスクを返す
//   - proper-lockfile によるディレクトリロックで複数プロセス間の排他を行い、ロック喪失時は
//     AbortSignal で処理を止める（AsyncLocalStorage で「今保持しているロック」を非同期文脈に伝播）
//   - 書き込みは「台帳（ledger）に intent 記録 → stage ディレクトリへ書く → rename で公開 → committed」
//     の 2 相コミット風手順で、クラッシュしても二重書き込みや中途半端な公開を防ぐ
//   - 既存メモリーが途中で変わった・ユーザーが編集/削除したものは復元せず 'conflict' とする
//   - LLM 呼び出し回数と予約トークンに予算（MEMORY_IMPORT_BUDGET）上限があり、リトライ後も消費量は保持
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getImportedProjectMemoryRoot } from '@qwen-code/qwen-code-core/memory/import-paths.js';
import {
  getUserAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  scanAutoMemorySnapshot,
  parseAutoMemoryTopicDocument,
} from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import {
  tokenizeMemoryRecallTerms,
  tokenizeMemoryRecallText,
} from '@qwen-code/qwen-code-core/memory/recall.js';
import { rebuildAutoMemoryIndexAtRoot } from '@qwen-code/qwen-code-core/memory/indexer.js';
import {
  validateMemoryImportBatchProposal,
  memoryImportReservation,
  type MemoryImportBatchProposal,
  type MemoryImportModelInput,
  type MemoryImportProposal,
} from '@qwen-code/qwen-code-core/memory/import-model.js';
import {
  MEMORY_IMPORT_BUDGET,
  packMemoryImportSections,
} from '@qwen-code/qwen-code-core/memory/import-budget.js';
import { resolveTrustedMemoryFile } from '@qwen-code/qwen-code-core/memory/trusted-memory-filesystem.js';
import {
  digest,
  previewSource,
  MemoryImportRequestError,
  type ImportSection,
} from './source.js';

// 【補足】指定 ID のタスクが存在しないことを表すエラー。code を 'ENOENT' にしておくことで
// ファイル未存在エラーと同様に扱える。serve/memory-import.ts では 'memory_import_not_found' に変換される。
export class MemoryImportNotFoundError extends Error {
  readonly code = 'ENOENT';
}

// 【補足】取り込み先スコープ。preview の 'unassigned' はここには無く、送信時に必ずどちらかを明示させる。
type Scope = 'project' | 'user';
// 【補足】クライアントから送られる選択 1 件（どのセクションを、どのスコープへ取り込むか）。
export interface ImportSelection {
  id: string;
  scope: Scope;
}
// 【補足】セクション単位の処理結果。status の意味:
//   pending=未処理 / added=新規メモリーとして追加 / duplicate=既存と重複 / conflict=既存メモリーの
//   変更等で安全に進められない / skipped=モデルが取り込み不要と判断 / failed=失敗（retry で再試行可能）
// refs は追加された文書の参照（'<scope>:imported/<id>/<n>.md'）。
export interface ImportItemResult {
  id: string;
  scope: Scope;
  status: 'pending' | 'added' | 'duplicate' | 'conflict' | 'skipped' | 'failed';
  reason?: string;
  refs?: string[];
}
// 【補足】クライアントへ返すタスクの公開表現。status: queued=待機 / running=実行中 /
// completed=全件完了 / partial=一部 failed / cancelled=キャンセル。
// usage は消費した LLM 呼び出し数・予約トークン、budget はその上限、result は集計値（publicTask() で計算）。
export interface ImportTask {
  version: 1;
  kind: 'task';
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  items: ImportItemResult[];
  usage: { modelCalls: number; reservedTokens: number };
  budget: { maxCalls: number; maxReservedTokens: number };
  result?: {
    sourceSections: number;
    newDocuments: number;
    duplicateSections: number;
    conflictSections: number;
    failedSections: number;
  };
}
// 【補足】ディスク上の task.json の形。requestDigest（選択内容のハッシュ）を追加で持ち、
// 同じ冪等キーで別の選択が送られたことを検出する。公開時には publicTask() で取り除く。
interface StoredTask extends ImportTask {
  requestDigest: string;
}
// 【補足】proposals.json に保存する「LLM 応答のジャーナル」1 件。1 回のモデル呼び出しでまとめて処理した
// セクション群（sections）と応答（proposal）、呼び出し時点の既存メモリーのダイジェスト（baseline）を保存する。
// 再実行時はモデルを呼び直さずこの応答を再利用し（予算の二重消費を防ぐ）、baseline と現在の既存メモリーが
// 食い違えば conflict にする。
interface PreparedBatch {
  baseline: Array<{ ref: string; digest: string }>;
  scope: Scope;
  sections: Array<{ id: string; key: string }>;
  proposal: MemoryImportBatchProposal;
}
// 【補足】ユーザーに理由をそのまま見せてよいエラー（予算切れ・コンテキスト過大）。run() の catch で
// これら以外の例外は汎用メッセージに置き換えられる（内部情報を漏らさないため）。
class ImportBudgetError extends Error {}
class ImportContextError extends Error {}
// 【補足】source.json の形。選択されたセクション本文とスコープを保持し、元ファイルが無くても再開できるようにする。
// `ImportSection & { scope: Scope }` は交差型（intersection type）で、両方のプロパティを併せ持つ型。
interface RetainedSource {
  sections: Array<ImportSection & { scope: Scope }>;
}
// 【補足】スコープごとの台帳（ledger.json）の 1 レコード。キーはセクション ID。
//   phase: 'intent'=stage に書いたが未公開 / 'committed'=公開済み（または追加なしで確定）
//   outputs: 書き込んだ文書の相対パスと、全文・本文のダイジェスト（後の編集/削除検出・重複判定用）
//   stage: 公開前の一時ディレクトリ名 / memoryVersion: intent 時点の既存メモリースナップショットのハッシュ
//   outcome: このセクションの結果（他タスクから同じセクションが来たときに再利用）
interface LedgerRecord {
  batchId: string;
  phase: 'intent' | 'committed';
  outputs: Array<{ relativePath: string; digest: string; bodyDigest: string }>;
  stage: string;
  memoryVersion?: string;
  outcome: ImportItemResult;
}
type Ledger = Record<string, LedgerRecord>;
// 【補足】AsyncLocalStorage は非同期処理の呼び出しチェーン全体で値を引き継ぐ仕組み（Java の ThreadLocal に
// 相当するが、await をまたいでも同じ「論理的な処理の流れ」に値が付いて回る）。ここでは「現在保持している
// ロックの AbortSignal」を入れ、writeJson() などの深い箇所からロック喪失を検知して書き込みを止める。
const heldLocks = new AsyncLocalStorage<AbortSignal>();
// 【補足】サービスのコンストラクター引数（local.ts / serve/memory-import.ts が組み立てる）。
//   projectRoot: プロジェクトスコープの書き込み先決定とタスク所有者（owner）の識別に使う
//   assertActive: ワークスペースがまだ有効（信頼済み等）か確認し、無効なら例外を投げる
//   propose: セクション群と既存メモリーを LLM に渡し、取り込み案（proposal）を返す
export interface ImportServiceOptions {
  projectRoot: string;
  assertActive: () => void;
  propose: (
    input: MemoryImportModelInput,
    signal: AbortSignal,
  ) => Promise<MemoryImportBatchProposal>;
}
// 【補足】ファイルの存在確認。lstat を使うのでシンボリックリンク自体も「存在」とみなす（リンク先は辿らない）。
// ENOENT 以外のエラー（権限など）は握りつぶさずそのまま投げる。
const exists = async (file: string) =>
  fs.lstat(file).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );

// Reject symlinked runtime state before reading or publishing private sources.
// 非公開のソースを読み書き・公開する前に、シンボリックリンクになっているランタイム状態を拒否する。
// 【補足】anchor（このファイル内の呼び出しでは常にランタイムベースディレクトリ this.base）から directory までの各階層を順に、
// 権限 0o700（所有者のみ）で作成（既存なら EEXIST を無視）し、実ディレクトリかつ非シンボリックリンク
// であることを確認する。directory が anchor の外を指す場合はパス脱出として拒否するため、
// メモリールート（imported/）もランタイムベース配下にある前提で呼ばれている。
async function privateDirectory(
  directory: string,
  anchor: string,
): Promise<void> {
  const relative = path.relative(anchor, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Import path escapes runtime.');
  let current = anchor;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    await fs.mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Import runtime directory must not be a symlink.');
  }
}
// 【補足】状態ファイル（JSON）を安全に読み込む。O_NOFOLLOW でリンクを辿らず、16MiB を超えるものは拒否。
// stat のサイズ +1 バイトまで読み、読み取り量がサイズを超えたら（開いた後に伸びたら）エラーにする。
// ジェネリクス <T> は戻り値の型を呼び出し側が指定する（JSON.parse の結果を T とみなすだけで実行時検証はしない）。
async function readJson<T>(file: string): Promise<T> {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
      throw new Error('Invalid import state file.');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > stat.size)
      throw new Error('Import state exceeds the supported limit.');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) as T;
  } finally {
    await handle.close();
  }
}
// 【補足】JSON をアトミックに書き込む: 一意な一時ファイルに書き（flag 'wx' = 既存なら失敗、0o600）、
// rename で置き換える。rename は同一ファイルシステム内でアトミックなので、読み手が書きかけの
// ファイルを見ることはない。書き込みの前後でロック保持シグナルを確認し、ロックを失っていたら
// 中断する（他プロセスがロックを取った後に古い状態で上書きしないため）。finally の rm は
// rename 失敗時の一時ファイル掃除（成功時は既に存在しないので force で無視される）。
async function writeJson(file: string, value: unknown): Promise<void> {
  heldLocks.getStore()?.throwIfAborted();
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try {
    heldLocks.getStore()?.throwIfAborted();
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
// 【補足】AbortSignal に対応していない（または応答が遅い）非同期処理を、シグナルで即座に打ち切れるようにする。
// Promise.race で「本来の処理」と「abort 時に reject する Promise」を競わせる。`let abort!:` の `!` は
// 確定代入アサーション（Promise コンストラクター内で必ず代入されることをコンパイラーに伝える）。
// finally でリスナーを外してメモリーリークを防ぐ。なお打ち切られても work() 自体は裏で走り続け得る。
async function abortable<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('Import cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
// 【補足】保存形式のタスクを公開形式に変換する。分割代入で requestDigest を取り除き（`_` 接頭辞は
// 未使用変数の lint 回避）、古いタスクに usage/budget が無い場合の既定値を補い、result 集計を計算する。
// structuredClone で深いコピーを返すので、呼び出し側が結果を変更しても内部状態に影響しない。
function publicTask(task: StoredTask): ImportTask {
  const { requestDigest: _requestDigest, ...result } = task;
  return structuredClone({
    ...result,
    usage: task.usage ?? { modelCalls: 0, reservedTokens: 0 },
    budget: task.budget ?? { maxCalls: 0, maxReservedTokens: 0 },
    result: {
      sourceSections: task.items.length,
      newDocuments: task.items
        .filter((item) => item.status === 'added')
        .reduce((n, item) => n + (item.refs?.length ?? 0), 0),
      duplicateSections: task.items.filter(
        (item) => item.status === 'duplicate',
      ).length,
      conflictSections: task.items.filter((item) => item.status === 'conflict')
        .length,
      failedSections: task.items.filter((item) => item.status === 'failed')
        .length,
    },
  });
}
// 【補足】LLM に渡す「既存メモリーのコンテキスト」を選ぶ（コンテキストウィンドウ節約）。
// 各既存文書について、インポート元テキストとの関連度を簡易判定する:
//   - タイトル/説明（2 語以上）や本文がソースに含まれる、または
//   - タイトル+キーワードの語のうち 2 語以上かつ半数以上がソースの語と一致
// 関連ありなら全文（重複判定の証拠）、関連なしならメタデータ JSON のみ（索引）を渡す。
// テキストは NFKC 正規化（全角/半角などの揺れを統一）+ 小文字化して比較する。
// 既存文書が構造化メタデータを持たない場合は ImportContextError で中断する。
function selectImportContext(
  existing: MemoryImportModelInput['existing'],
  sources: readonly string[],
): MemoryImportModelInput['existing'] {
  const queries = sources.map((source) => ({
    text: source.normalize('NFKC').toLowerCase(),
    terms: tokenizeMemoryRecallTerms(source),
  }));
  const index = existing.map((item) => {
    const parsed = parseAutoMemoryTopicDocument('existing.md', item.content);
    if (!parsed)
      throw new ImportContextError(
        'Existing memory has no bounded metadata index. Repair its native metadata before importing.',
      );
    const metadata = JSON.stringify({
      name: parsed.title,
      description: parsed.description,
      type: parsed.type,
      category: parsed.category,
      keywords: parsed.keywords,
      usage_scenarios: parsed.usageScenarios,
    });
    const words = tokenizeMemoryRecallText(
      [parsed.title, ...parsed.keywords].join(' '),
    );
    const anchors = [parsed.title, parsed.description]
      .map((text) => text.normalize('NFKC').toLowerCase().trim())
      .filter((text) => tokenizeMemoryRecallText(text).length >= 2);
    const body = parsed.body.normalize('NFKC').toLowerCase().trim();
    const relevant = queries.some(({ text, terms }) => {
      if (
        anchors.some((anchor) => text.includes(anchor)) ||
        (body.length > 0 && text.includes(body))
      )
        return true;
      const shared = words.filter((word) => terms.has(word));
      return shared.length >= 2 && shared.length >= words.length / 2;
    });
    return {
      ref: item.ref,
      content: relevant ? item.content : metadata,
      indexOnly: !relevant,
    };
  });
  // Relevant full documents are evidence; index-only metadata is an index.
  // Keep the evidence first, then admit index entries while the serialized
  // context fits. Relevant evidence that cannot fit still fails closed.
  //
  // 日本語
  // 関連する全文ドキュメントは「証拠」、索引のみのメタデータは「索引」である。
  // 証拠を先に入れ、その後シリアライズ後のコンテキストが収まる範囲で索引エントリーを追加する。
  // 収まらない関連証拠がある場合は、安全側に倒して失敗させる（fail closed）。
  // 【補足】bytes = 2 は JSON 配列の `[` `]` の分、各要素の +1 は区切りカンマの分。
  // 証拠を省くと LLM が重複を見落として同じ知識を再作成し得るため、省略せずエラーにしている。
  const context: MemoryImportModelInput['existing'] = [];
  let bytes = 2;
  for (const entry of [
    ...index.filter((item) => !item.indexOnly),
    ...index.filter((item) => item.indexOnly),
  ]) {
    const size =
      Buffer.byteLength(JSON.stringify(entry)) + (context.length ? 1 : 0);
    if (bytes + size > MEMORY_IMPORT_BUDGET.contextBytes) {
      if (!entry.indexOnly)
        throw new ImportContextError(
          'Relevant existing evidence exceeds the 32 KiB import context budget. Select a narrower source group or consolidate existing memory before retrying. No model call was made.',
        );
      continue;
    }
    bytes += size;
    context.push(entry);
  }
  return context;
}

// 【補足】LLM の提案がスコープ制約を守っているか判定する。ユーザースコープ（全プロジェクト共通）には
// type が 'user'（ユーザー像）か 'feedback'（作業スタイルへのフィードバック）の文書しか入れてはならない
// （プロジェクト固有知識がユーザーメモリーに混入するのを防ぐ）。プロジェクトスコープは制約なし。
function respectsImportScope(
  proposal: MemoryImportProposal,
  scope: Scope,
): boolean {
  return (
    scope !== 'user' ||
    proposal.documents.every((content) => {
      const type = parseAutoMemoryTopicDocument('import.md', content)?.type;
      return type === 'user' || type === 'feedback';
    })
  );
}

// 【補足】メモリーインポートの公開 API を持つサービス。主なメソッド:
//   submit()=タスク登録して実行開始 / get()・list()=状態取得 / source()=保持中のセクション本文取得 /
//   cancel()=キャンセル / retry()=failed 項目の再実行 / idle()=実行完了待ち / recover()=起動時の再開
// 実処理は private の run() → importSection() → prepareProposal() の順に呼ばれる。
export class MemoryImportService {
  // 【補足】ランタイムベース（通常 ~/.qwen。QWEN_RUNTIME_DIR 等で変更可）配下に状態を置く。
  // フィールド初期化子はコンストラクター本体より先に評価される。
  private readonly base = Storage.getRuntimeBaseDir();
  private readonly state = path.join(this.base, 'memory-import');
  // 【補足】owner はプロジェクトルートのハッシュ。タスクをプロジェクトごとに分離するためのディレクトリ名。
  private readonly owner: string;
  // 【補足】このプロセス内で実行中のワーカー（タスク ID → 完了 Promise）と、その中断用コントローラー。
  // 同一タスクを二重に走らせないためと、cancel()/idle() から待ち合わせるために使う。
  private readonly workers = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  // 【補足】`private readonly options` はパラメータープロパティ（引数宣言と同時にフィールド定義・代入する
  // TypeScript の省略記法。Java でコンストラクター内に this.options = options と書くのに相当）。
  constructor(private readonly options: ImportServiceOptions) {
    this.owner = digest(path.resolve(options.projectRoot));
  }
  // 【補足】状態ファイルを読む前に、ベースから親ディレクトリまでの各階層が実ディレクトリ
  // （シンボリックリンクでない）ことを確認する。privateDirectory() と違ってディレクトリは作らない。
  private async readState<T>(file: string): Promise<T> {
    const relative = path.relative(this.base, path.dirname(file));
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Import state escapes runtime.');
    let current = this.base;
    for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('Invalid import state directory.');
    }
    return readJson<T>(file);
  }
  // 【補足】タスク ID（SHA-256 の 16 進 64 桁）を検証してからディレクトリパスを返す。
  // 外部から渡された ID でパスを組み立てるので、形式チェックでパストラバーサルを防ぐ。
  private taskDir(id: string): string {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new MemoryImportRequestError('Invalid import batch ID.');
    return path.join(this.state, 'batches', this.owner, id);
  }
  // Private sources must never be written into a Git checkout, even when a
  // runtime environment variable points into one. Admission (submit/retry via
  // prepare) and recovery both enforce this before any batch is kicked.
  //
  // 日本語
  // 非公開のソースは、ランタイム用の環境変数が Git チェックアウト内を指している場合でも、
  // 決して Git チェックアウトの中に書き込んではならない。受け付け（prepare 経由の submit/retry）と
  // リカバリーの両方が、バッチを起動する前にこれを強制する。
  // 【補足】誤ってコミット・push されて個人のメモリー内容が漏れるのを防ぐため。チェックは 2 回行う:
  //   1. 論理パス（path.resolve）で各祖先に .git があるか
  //   2. ディレクトリ作成後、realpath（シンボリックリンク解決後の実パス）で再度確認
  private async assertRuntimeOutsideGit(): Promise<void> {
    let current = path.resolve(this.base);
    while (true) {
      if (await exists(path.join(current, '.git')))
        throw new Error(
          'Memory import requires a runtime directory outside Git checkouts.',
        );
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    await fs.mkdir(this.base, { recursive: true, mode: 0o700 });
    current = await fs.realpath(this.base);
    while (true) {
      if (await exists(path.join(current, '.git')))
        throw new Error(
          'Memory import requires a private runtime outside Git checkouts.',
        );
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  // 【補足】書き込みを伴う操作（submit/retry）の前提条件チェックと、バッチ格納ディレクトリの用意。
  private async prepare(): Promise<void> {
    this.options.assertActive();
    await this.assertRuntimeOutsideGit();
    await privateDirectory(
      path.join(this.state, 'batches', this.owner),
      this.base,
    );
  }
  // 【補足】ディレクトリ単位のプロセス間ロックを取得して run を実行する汎用ヘルパー。
  // 3 種類のシグナルを組み合わせる:
  //   - ownership: このロックの所有権。proper-lockfile がロック喪失（compromised）を検知したら abort
  //   - held: 親ロック（入れ子でロックしている場合）と自分の所有権のいずれかが失われたら abort
  //     → heldLocks（AsyncLocalStorage）に入れ、writeJson 等が参照する
  //   - work: held に加え、呼び出し側のキャンセルシグナルでも abort。run に渡される
  // ロック取得: retries: 0 で即時試行し、ELOCKED（他者が保持中）なら 250ms 待って再試行（ポーリング）。
  // stale: 120 秒更新されないロックは放棄されたとみなす / update: 10 秒ごとにロックの mtime を更新。
  private async locked<T>(
    directory: string,
    run: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    await privateDirectory(directory, this.base);
    const ownership = new AbortController();
    const parent = heldLocks.getStore();
    const held = parent
      ? AbortSignal.any([parent, ownership.signal])
      : ownership.signal;
    // Cancellation may persist a terminal status; losing ownership may not.
    // キャンセル時は終了状態（cancelled 等）を永続化してよいが、所有権を失った場合はしてはならない。
    // 【補足】そのため writeJson が見る heldLocks には held（キャンセルを含まない）を入れ、
    // キャンセルシグナルを含む work とは分けている。
    const work = signal ? AbortSignal.any([signal, held]) : held;
    let release: (() => Promise<void>) | undefined;
    while (!release) {
      work.throwIfAborted();
      this.options.assertActive();
      try {
        release = await lockfile.lock(directory, {
          realpath: false,
          stale: 120_000,
          update: 10_000,
          retries: 0,
          onCompromised: () => {
            ownership.abort(new Error('Import lock lost.'));
          },
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    try {
      work.throwIfAborted();
      // 【補足】heldLocks.run(held, fn) の中で実行される非同期処理全体から getStore() で held が見える。
      // 実行後にも所有権を確認し、途中でロックを失っていたら結果を返さず例外にする。
      const result = await heldLocks.run(held, () => run(work));
      held.throwIfAborted();
      return result;
    } finally {
      // 【補足】所有権を失っていなければロックを解放し、最後に ownership を abort して
      // このロック配下で残っている処理（入れ子のシグナル）にも終了を伝える。
      try {
        if (!ownership.signal.aborted) await release();
      } finally {
        ownership.abort(new Error('Import lock released.'));
      }
    }
  }
  // 【補足】インポートタスクを登録し、バックグラウンドで実行を開始して即座にタスク状態を返す。
  // 引数はすべて unknown（外部入力）で、ここで検証する:
  //   input: ソース集合（previewSource() で再計算し、クライアントのプレビューを信用しない）
  //   selections: ImportSelection の配列（1〜2048 件、選択可能なセクション ID、重複なし）
  //   key: 冪等キー（英数字・_・- の 1〜128 文字）
  // タスク ID = hash(owner + key)。既に同じタスクがあれば、選択内容が同じ場合のみ既存タスクを返す。
  // admission（受け付け）ロック下で確認・作成するので、同時送信でも二重作成されない。
  async submit(
    input: unknown,
    selections: unknown,
    key: unknown,
  ): Promise<ImportTask> {
    this.options.assertActive();
    const preview = previewSource(input);
    if (
      typeof key !== 'string' ||
      !/^[\w-]{1,128}$/.test(key) ||
      !Array.isArray(selections) ||
      !selections.length ||
      selections.length > 2048
    )
      throw new MemoryImportRequestError(
        'Provide an idempotency key and explicit non-empty selection.',
      );
    const seen = new Set<string>();
    const selected = selections
      .map((value: unknown) => {
        if (!value || typeof value !== 'object')
          throw new MemoryImportRequestError('Invalid selection.');
        const selection = value as ImportSelection;
        const section = preview.sections.find(
          (item) => item.id === selection.id && item.selectable,
        );
        if (
          !section ||
          seen.has(selection.id) ||
          !['project', 'user'].includes(selection.scope)
        )
          throw new MemoryImportRequestError(
            'Invalid, duplicate or unavailable section selection.',
          );
        seen.add(selection.id);
        return { ...section, scope: selection.scope };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    // 【補足】ID 順にソートしてから requestDigest を計算するので、選択の送信順が違っても同じ選択とみなされる。
    const retained = JSON.stringify({ sections: selected });
    if (Buffer.byteLength(retained) > 16 * 1024 * 1024)
      throw new MemoryImportRequestError(
        'Selected contextual source exceeds the retained snapshot limit.',
      );
    const requestDigest = digest(JSON.stringify(selected));
    const id = digest(`${this.owner}\0${key}`);
    await this.prepare();
    const dir = this.taskDir(id);
    return this.locked(
      path.join(this.state, 'admission', this.owner),
      async () => {
        this.options.assertActive();
        if (await exists(path.join(dir, 'task.json'))) {
          const task = await this.readState<StoredTask>(
            path.join(dir, 'task.json'),
          );
          if (task.requestDigest !== requestDigest)
            throw new MemoryImportRequestError(
              'Idempotency key was already used with a different selection.',
            );
          this.kick(id);
          return publicTask(task);
        }
        await privateDirectory(dir, this.base);
        await writeJson(path.join(dir, 'source.json'), { sections: selected });
        const now = new Date().toISOString();
        const task: StoredTask = {
          version: 1,
          kind: 'task',
          id,
          status: 'queued',
          createdAt: now,
          updatedAt: now,
          requestDigest,
          usage: { modelCalls: 0, reservedTokens: 0 },
          budget: {
            maxCalls: MEMORY_IMPORT_BUDGET.maxCalls,
            maxReservedTokens: MEMORY_IMPORT_BUDGET.maxReservedTokens,
          },
          items: selected.map((section) => ({
            id: section.id,
            scope: section.scope,
            status: 'pending',
          })),
        };
        await writeJson(path.join(dir, 'task.json'), task);
        this.kick(id);
        return publicTask(task);
      },
    );
  }
  // 【補足】タスクのワーカー（run()）をバックグラウンドで起動する（await しない＝fire-and-forget）。
  // 同じタスクが既に動いていれば何もしない。エラーは捨てるが、状態はディスクに残っているので
  // retry/recover で再開できる。完了時に workers/controllers から自分を除去する。
  private kick(id: string): void {
    if (this.workers.has(id)) return;
    // A worker owns its task lock independently of submit's admission lock.
    // ワーカーは submit の受け付けロックとは独立して、自身のタスクロックを保持する。
    // 【補足】heldLocks.exit() で AsyncLocalStorage の文脈から抜けてから run() を呼ぶ。こうしないと
    // submit の admission ロックのシグナルを親として引き継ぎ、submit が終わってロックを解放した時点で
    // ワーカーまで中断されてしまう。
    const worker = heldLocks
      .exit(() => this.run(id))
      .catch(() => {
        /* Durable state is retained for retry/recovery. （永続化された状態は retry/リカバリーのために保持される） */
      })
      .finally(() => {
        this.workers.delete(id);
        this.controllers.delete(id);
      });
    this.workers.set(id, worker);
  }
  // 【補足】プロセス再起動後などに、queued/running のまま残っているタスクを再開する。
  // 呼び出し元は serve/memory-import.ts（ワークスペースの最初のインポート要求時にサービスを作るとき）。
  async recover(): Promise<void> {
    this.options.assertActive();
    const root = path.join(this.state, 'batches', this.owner);
    if (!(await exists(root))) return;
    await this.assertRuntimeOutsideGit();
    await privateDirectory(root, this.base);
    for (const id of (await fs.readdir(root)).filter((id) =>
      /^[a-f0-9]{64}$/.test(id),
    )) {
      // Isolate a damaged batch: one unreadable task must not stop the
      // recovery of its siblings. The damaged batch stays on disk for an
      // explicit retry/status call to report.
      //
      // 日本語
      // 破損したバッチを隔離する: 読めないタスクが 1 つあっても、兄弟タスクのリカバリーを止めてはならない。
      // 破損したバッチはディスクに残し、明示的な retry/status 呼び出しで報告させる。
      const task = await this.readState<StoredTask>(
        path.join(this.taskDir(id), 'task.json'),
      ).catch(() => undefined);
      if (task && (task.status === 'running' || task.status === 'queued'))
        this.kick(id);
    }
  }
  // 【補足】このプロジェクト（owner）の全タスクを作成日時の新しい順で返す。
  async list(): Promise<ImportTask[]> {
    this.options.assertActive();
    const root = path.join(this.state, 'batches', this.owner);
    if (!(await exists(root))) return [];
    await privateDirectory(root, this.base);
    const result: ImportTask[] = [];
    for (const id of (await fs.readdir(root)).filter((id) =>
      /^[a-f0-9]{64}$/.test(id),
    )) {
      // Skip a damaged batch rather than failing the whole listing; its
      // explicit status call still reports the storage failure.
      // 一覧全体を失敗させるのではなく破損したバッチを読み飛ばす。個別の状態取得呼び出しでは
      // 引き続きストレージ障害が報告される。
      const task = await this.get(id).catch(() => undefined);
      if (task) result.push(task);
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  // 【補足】タスク状態を 1 件取得する。未存在なら MemoryImportNotFoundError（cause に元エラーを保持）。
  // cancel.json があれば、ワーカーがまだ状態を書き換えていなくても cancelled として見せる（completed を除く）。
  async get(id: string): Promise<ImportTask> {
    this.options.assertActive();
    const task = await this.readState<StoredTask>(
      path.join(this.taskDir(id), 'task.json'),
    ).catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
        throw new MemoryImportNotFoundError('Import batch not found.', {
          cause,
        });
      throw cause;
    });
    if (
      task.status !== 'completed' &&
      (await exists(path.join(this.taskDir(id), 'cancel.json')))
    )
      task.status = 'cancelled';
    return publicTask(task);
  }

  // 【補足】タスクに保持されているセクション本文を返す（UI で元テキストを確認する用途【推測】）。
  // 先に get() を呼ぶのは、タスクの存在確認とアクティブ確認のため。
  async source(id: string, sectionId: string): Promise<ImportSection> {
    await this.get(id);
    const source = await this.readState<RetainedSource>(
      path.join(this.taskDir(id), 'source.json'),
    );
    const section = source.sections.find((item) => item.id === sectionId);
    if (!section)
      throw new MemoryImportRequestError(
        'Source section not found in this batch.',
      );
    return section;
  }
  // 【補足】タスクをキャンセルする。手順:
  //   1. このプロセス内のワーカーを即 abort
  //   2. cancel.json を書いて永続的にキャンセルを記録（別プロセスのワーカーも run() のループで検知する）
  //   3. 再度 abort（1 と 2 の間に起動したワーカーにも確実に伝えるため【推測】）し、ワーカー終了を待って最新状態を返す
  // completed のタスクはキャンセルできないのでそのまま返す。
  async cancel(id: string): Promise<ImportTask> {
    this.options.assertActive();
    this.controllers.get(id)?.abort();
    const task = await this.get(id);
    if (task.status === 'completed') return task;
    await writeJson(path.join(this.taskDir(id), 'cancel.json'), {
      cancelled: true,
    });
    this.controllers.get(id)?.abort();
    await this.workers.get(id);
    return this.get(id);
  }

  // 【補足】failed の項目を pending に戻し、キャンセル記録を消してタスクを queued に戻し再実行する。
  // completed のタスクは何もしない。消費済みの予算（usage）はリセットしない点に注意。
  // 呼び出し元の例: commands/memory.ts の `--retry` 指定時。
  async retry(id: string): Promise<ImportTask> {
    await this.get(id);
    await this.prepare();
    // A worker registered by submit() or a previous retry is still running:
    // wait for it instead of returning early, otherwise explicit retry loses
    // the race and failed items stay unpromoted.
    //
    // 日本語
    // submit() や前回の retry で登録されたワーカーがまだ実行中の場合: 早期に戻らずその終了を待つ。
    // さもないと明示的な retry が競合に負け、failed の項目が pending に戻されないままになる。
    await this.workers.get(id);
    const dir = this.taskDir(id);
    const result = await this.locked(dir, async () => {
      const task = await this.readState<StoredTask>(
        path.join(dir, 'task.json'),
      );
      if (task.status === 'completed') return publicTask(task);
      await fs.rm(path.join(dir, 'cancel.json'), { force: true });
      for (const item of task.items)
        if (item.status === 'failed') {
          item.status = 'pending';
          delete item.reason;
        }
      task.status = 'queued';
      task.updatedAt = new Date().toISOString();
      await writeJson(path.join(dir, 'task.json'), task);
      return publicTask(task);
    });
    this.kick(id);
    return result;
  }
  // 【補足】このプロセス内のワーカーが終わるまで待ってから状態を返す（CLI の同期的な --apply 実行で使用）。
  async idle(id: string): Promise<ImportTask> {
    await this.workers.get(id);
    return this.get(id);
  }
  // 【補足】タスク本体の実行（ワーカー）。タスクロック下で:
  //   1. task.json / source.json を読み、queued/running 以外なら終了
  //   2. 古い形式のタスクに usage/budget を補完（`??=` は null/undefined のときだけ代入する演算子）
  //   3. セクションをバッチ順（packMemoryImportSections）に並べ、pending の項目ごとに importSection() を実行
  //      - 各項目の処理前と公開直前（assertCommit コールバック）で cancel.json を確認し、キャンセルならループを抜ける
  //      - 失敗したら failed にし、予算/コンテキスト以外のエラーは汎用メッセージに置き換える
  //      - 1 項目ごとに task.json を保存（途中で落ちても進捗が残る）
  //   4. 最終状態を cancelled / partial / completed のいずれかに決めて保存
  private async run(id: string): Promise<void> {
    const dir = this.taskDir(id);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    await this.locked(
      dir,
      async (signal) => {
        const task = await this.readState<StoredTask>(
          path.join(dir, 'task.json'),
        );
        if (!['queued', 'running'].includes(task.status)) return;
        const source = await this.readState<RetainedSource>(
          path.join(dir, 'source.json'),
        );
        if (!task.usage) {
          task.usage = { modelCalls: 0, reservedTokens: 0 };
          task.budget = { maxCalls: 0, maxReservedTokens: 0 };
        }
        task.budget ??= { maxCalls: 0, maxReservedTokens: 0 };
        task.status = 'running';
        await writeJson(path.join(dir, 'task.json'), task);
        for (const section of packMemoryImportSections(
          source.sections,
        ).flat()) {
          const item = task.items.find((item) => item.id === section.id)!;
          if (item.status !== 'pending') continue;
          if (await exists(path.join(dir, 'cancel.json'))) controller.abort();
          if (controller.signal.aborted) break;
          try {
            this.options.assertActive();
            // 【補足】importSection() の結果（ImportItemResult）で item を上書きする。引数の 2 つのコールバックは
            //   - 提案取得: prepareProposal() でジャーナル再利用または LLM 呼び出し
            //   - assertCommit: 公開（rename）直前に呼ばれ、キャンセル・非アクティブなら中断させる
            Object.assign(
              item,
              await this.importSection(
                section,
                id,
                signal,
                (before, ledger, proposalSignal) =>
                  this.prepareProposal(
                    section,
                    source,
                    task,
                    before,
                    ledger,
                    proposalSignal,
                  ),
                async () => {
                  if (await exists(path.join(dir, 'cancel.json')))
                    controller.abort();
                  controller.signal.throwIfAborted();
                  this.options.assertActive();
                },
              ),
            );
          } catch (error) {
            if (controller.signal.aborted) break;
            item.status = 'failed';
            item.reason =
              error instanceof ImportBudgetError ||
              error instanceof ImportContextError
                ? error.message
                : 'Import could not finish. Existing memories were preserved; retry after resolving runtime, model or storage availability.';
          }
          task.updatedAt = new Date().toISOString();
          await writeJson(path.join(dir, 'task.json'), task);
        }
        task.status = controller.signal.aborted
          ? 'cancelled'
          : task.items.some((item) => item.status === 'failed')
            ? 'partial'
            : 'completed';
        task.updatedAt = new Date().toISOString();
        await writeJson(path.join(dir, 'task.json'), task);
      },
      controller.signal,
    );
  }
  // 【補足】あるセクションに対する LLM の提案（new/duplicate/skip/conflict と文書群）を得る。
  //   1. proposals.json に同じスコープでこのセクションを含むジャーナルがあれば再利用（モデルは呼ばない）
  //      ただしスコープ違反の応答なら、その項目だけジャーナルから外して取り直す
  //   2. 無ければ、同じスコープ・グループの未処理セクションをまとめてバッチ化し、既存メモリーの
  //      コンテキストを選んで予算チェック → usage を先に加算して保存 → LLM 呼び出し → 応答検証
  //      → ジャーナルに保存（予算を先に記録するのは、クラッシュしても消費を取りこぼさないため）
  //   3. ジャーナルの baseline（+ 台帳で確定済みの出力）と現在の既存メモリーを比較し、
  //      食い違えば 'conflict' を返す（古い提案で他人の編集を上書きしないため）
  private async prepareProposal(
    section: ImportSection & { scope: Scope },
    source: RetainedSource,
    task: StoredTask,
    before: { existing: MemoryImportModelInput['existing'] },
    ledger: Ledger,
    signal: AbortSignal,
  ): Promise<MemoryImportProposal> {
    const dir = this.taskDir(task.id);
    const journalFile = path.join(dir, 'proposals.json');
    const journals = (await exists(journalFile))
      ? await this.readState<PreparedBatch[]>(journalFile)
      : [];
    let journal = journals.find(
      (entry) =>
        entry.scope === section.scope &&
        entry.sections.some((item) => item.id === section.id),
    );
    if (
      journal &&
      !respectsImportScope(
        journal.proposal.items.find((item) => item.id === section.id)!,
        section.scope,
      )
    ) {
      // Older tasks could retain a response before enforcing its scope. Keep
      // sibling decisions and their baseline; only the invalid item is retried.
      // 古いタスクでは、スコープを強制する前の応答が保持されている可能性がある。兄弟項目の判断と
      // その baseline は残し、不正な項目だけを再試行する。
      journal.sections = journal.sections.filter(
        (item) => item.id !== section.id,
      );
      journal.proposal.items = journal.proposal.items.filter(
        (item) => item.id !== section.id,
      );
      if (!journal.sections.length)
        journals.splice(journals.indexOf(journal), 1);
      await writeJson(journalFile, journals);
      journal = undefined;
    }
    if (!journal) {
      const eligible = source.sections.filter(
        (candidate) =>
          candidate.scope === section.scope &&
          candidate.groupId === section.groupId &&
          task.items.some(
            (item) => item.id === candidate.id && item.status === 'pending',
          ) &&
          !ledger[candidate.id] &&
          !journals.some((entry) =>
            entry.sections.some((item) => item.id === candidate.id),
          ),
      );
      const batch = packMemoryImportSections(eligible).find((items) =>
        items.some((item) => item.id === section.id),
      );
      if (!batch) throw new Error('Source batch is unavailable.');
      const input: MemoryImportModelInput = {
        scope: section.scope,
        sources: batch.map(({ id, content }) => ({ id, content })),
        existing: selectImportContext(
          before.existing,
          batch.map((item) => item.content),
        ),
      };
      // 【補足】予算チェック。タスクに記録された上限と現行コードの上限のうち小さい方を使う
      // （古いタスクが緩い上限を持っていても現行の上限を超えないように）。
      const reserved = memoryImportReservation(input);
      if (
        task.usage.modelCalls >=
          Math.min(task.budget.maxCalls, MEMORY_IMPORT_BUDGET.maxCalls) ||
        task.usage.reservedTokens + reserved >
          Math.min(
            task.budget.maxReservedTokens,
            MEMORY_IMPORT_BUDGET.maxReservedTokens,
          )
      )
        throw new ImportBudgetError(
          'Import budget exhausted. Retry preserves this budget; split remaining sources into an explicitly confirmed new task.',
        );
      signal.throwIfAborted();
      task.usage.modelCalls++;
      task.usage.reservedTokens += reserved;
      await writeJson(path.join(dir, 'task.json'), task);
      let proposal: MemoryImportBatchProposal;
      try {
        proposal = validateMemoryImportBatchProposal(
          await abortable(signal, () => this.options.propose(input, signal)),
          batch.map((item) => item.id),
        );
        if (
          proposal.items.some(
            (item) => !respectsImportScope(item, section.scope),
          )
        )
          throw new ImportContextError(
            'Model returned project knowledge for user memory. Retry to request a scope-valid response; consumed budget is retained.',
          );
      } catch (error) {
        // 【補足】キャンセル以外の失敗では、同じバッチの全項目を failed にする（1 回の呼び出しを共有しているため）。
        // 処理中の項目は呼び出し元 run() の catch で改めて failed と理由が設定され、同じバッチの他項目は
        // failed のまま（pending ではないので）run() のループで飛ばされ、retry 待ちになる。
        if (!signal.aborted)
          for (const item of task.items)
            if (batch.some((section) => section.id === item.id)) {
              item.status = 'failed';
              item.reason =
                'Model batch failed validation or execution; explicit retry retains its consumed budget.';
            }
        throw error;
      }
      signal.throwIfAborted();
      journal = {
        scope: section.scope,
        sections: batch.map((item) => ({
          id: item.id,
          key: item.id,
        })),
        baseline: before.existing.map((item) => ({
          ref: item.ref,
          digest: digest(item.content),
        })),
        proposal,
      };
      journals.push(journal);
      await writeJson(journalFile, journals);
    }
    // 【補足】「期待される既存メモリー」= LLM 呼び出し時の baseline + その後このインポート自身が
    // 確定（committed）させた出力。これと現在の既存メモリーが完全一致しなければ、外部で変更があったとみなす。
    const expected = new Map(
      journal.baseline.map((item) => [item.ref, item.digest]),
    );
    for (const record of Object.values(ledger)) {
      if (record.phase === 'committed')
        for (const output of record.outputs) {
          const ref = `${section.scope}:${output.relativePath}`;
          if (!expected.has(ref)) expected.set(ref, output.digest);
        }
    }
    if (
      expected.size !== before.existing.length ||
      before.existing.some(
        (item) => expected.get(item.ref) !== digest(item.content),
      )
    )
      return {
        decision: 'conflict',
        reason:
          'Existing memory changed since this batch was consolidated; retained proposals cannot overwrite edits or restore forgotten knowledge.',
        documents: [],
      };
    return journal.proposal.items.find((item) => item.id === section.id)!;
  }
  // 【補足】指定スコープの既存メモリー文書をすべて読み、ref 順に並べたスナップショットを返す。
  // version は全内容のハッシュで、「処理の前後で既存メモリーが変わっていないか」の比較に使う。
  // スキャンが不完全（上限超過等）なら安全のため中断する。
  private async snapshot(scope: Scope): Promise<{
    version: string;
    existing: MemoryImportModelInput['existing'];
  }> {
    const snapshot = await scanAutoMemorySnapshot(this.options.projectRoot, {
      scopes: [scope],
      trustedProject: true,
      uncapped: true,
    });
    if (!snapshot.sourceStatus.complete)
      throw new Error('Existing memory scan is incomplete.');
    const existing: MemoryImportModelInput['existing'] = [];
    for (const doc of snapshot.docs)
      existing.push({
        ref: `${scope}:${doc.relativePath}`,
        content: await fs.readFile(doc.filePath, 'utf8'),
      });
    existing.sort((a, b) => a.ref.localeCompare(b.ref));
    return { version: digest(JSON.stringify(existing)), existing };
  }
  // 【補足】1 セクションを取り込む中核処理。スコープのメモリールートごとのロック（scopes/<hash>）下で動き、
  // 同じメモリールートへ複数タスクが同時に書き込まないようにする。大きく 2 つの経路がある:
  // (A) 台帳に既存レコードがある（以前の実行で処理済み・途中で落ちた）場合:
  //     - intent のまま stage が残り未公開で、既存メモリーが intent 時点から変わっていれば intent を破棄して (B) へ
  //     - intent で未公開なら stage の内容をダイジェスト検証してから rename で公開（クラッシュ後の再開）
  //     - 出力ファイルが編集/削除されていれば 'conflict'（復元しない）
  //     - committed にして索引を再構築。同じタスクなら前回の結果、別タスクなら 'duplicate' 等を返す
  // (B) 新規の場合:
  //     1. スナップショット取得 → 提案取得 → 再スナップショットで変化がないか確認 → assertCommit
  //     2. new 以外の判断（skip/duplicate/conflict）はそのまま結果に（skip/duplicate は台帳に記録）
  //     3. new の文書を検証・重複除去（過去のインポート出力・既存メモリー・同一提案内）
  //     4. stage に書き込み → 台帳に intent を記録 → 既存メモリー不変を再確認 → rename で公開
  //        → 台帳を committed に → 索引（MEMORY.md 等）を再構築
  private async importSection(
    section: ImportSection & { scope: Scope },
    batchId: string,
    signal: AbortSignal,
    propose: (
      before: { existing: MemoryImportModelInput['existing'] },
      ledger: Ledger,
      signal: AbortSignal,
    ) => Promise<MemoryImportProposal>,
    assertCommit: () => Promise<void>,
  ): Promise<ImportItemResult> {
    const root =
      section.scope === 'user'
        ? getUserAutoMemoryRoot()
        : getImportedProjectMemoryRoot(this.options.projectRoot, true);
    const scopeState = path.join(this.state, 'scopes', digest(root));
    return this.locked(
      scopeState,
      async (signal) => {
        signal.throwIfAborted();
        this.options.assertActive();
        if ((await exists(root)) && (await fs.lstat(root)).isSymbolicLink())
          throw new ImportContextError(
            'Memory import does not support a symlinked memory root. Use a non-symlink memory root before retrying; existing memories were not changed.',
          );
        const ledgerPath = path.join(scopeState, 'ledger.json');
        const ledger: Ledger = (await exists(ledgerPath))
          ? await this.readState(ledgerPath)
          : {};
        const key = section.id;
        let previous: LedgerRecord | undefined = ledger[key];
        // 【補足】未公開の intent を台帳から消し、stage ディレクトリを削除する（台帳を先に更新して
        // 「台帳にあるのに stage が無い」中途状態を避ける順序）。
        const discardUnpublishedIntent = async (stage: string) => {
          signal.throwIfAborted();
          this.options.assertActive();
          delete ledger[key];
          await writeJson(ledgerPath, ledger);
          heldLocks.getStore()?.throwIfAborted();
          await fs.rm(stage, { recursive: true, force: true });
        };
        const outcome = (
          status: ImportItemResult['status'],
          reason?: string,
        ): ImportItemResult => ({
          id: section.id,
          scope: section.scope,
          status,
          ...(reason ? { reason } : {}),
        });
        // 【補足】↑ `...(cond ? { reason } : {})` は reason があるときだけプロパティを追加する慣用句。
        // 経路 (A) の前段: 未公開 intent の時点から既存メモリーが変わっていたら、古い提案は捨てて作り直す。
        if (previous?.phase === 'intent') {
          const stage = path.join(scopeState, previous.stage);
          if (
            (await exists(stage)) &&
            !(await exists(path.join(root, 'imported', key))) &&
            (await this.snapshot(section.scope)).version !==
              previous.memoryVersion
          ) {
            await discardUnpublishedIntent(stage);
            previous = undefined;
          }
        }
        // 【補足】経路 (A): 以前の記録を使って公開の完了・整合性確認を行う。
        if (previous) {
          const stage = path.join(scopeState, previous.stage);
          const destination = path.join(root, 'imported', key);
          if (
            previous.phase === 'intent' &&
            (await exists(stage)) &&
            !(await exists(destination))
          ) {
            for (const output of previous.outputs) {
              const file = path.join(stage, path.basename(output.relativePath));
              if (digest(await fs.readFile(file, 'utf8')) !== output.digest)
                throw new Error('Invalid staged import.');
            }
            signal.throwIfAborted();
            this.options.assertActive();
            await privateDirectory(path.join(root, 'imported'), this.base);
            signal.throwIfAborted();
            this.options.assertActive();
            await assertCommit();
            heldLocks.getStore()?.throwIfAborted();
            await fs.rename(stage, destination);
          }
          // 【補足】公開済みの各出力が、書いたときのまま残っているかを信頼済みパス解決経由で確認する。
          for (const output of previous.outputs) {
            const file = await resolveTrustedMemoryFile(
              root,
              getMemoryRootTrustedAnchor(root),
              output.relativePath,
            );
            if (
              !file ||
              digest(await fs.readFile(file, 'utf8')) !== output.digest
            )
              return outcome(
                'conflict',
                'Previously imported memory was edited or forgotten; it will not be restored.',
              );
          }
          previous.phase = 'committed';
          await writeJson(ledgerPath, ledger);
          await rebuildAutoMemoryIndexAtRoot(root, section.scope);
          if (previous.batchId === batchId)
            return {
              ...previous.outcome,
              id: section.id,
              scope: section.scope,
            };
          return outcome(
            previous.outcome.status === 'added'
              ? 'duplicate'
              : previous.outcome.status,
            'This source has already been processed.',
          );
        }
        // 【補足】経路 (B): 新規処理。
        const before = await this.snapshot(section.scope);
        const proposal = await propose(before, ledger, signal);
        signal.throwIfAborted();
        this.options.assertActive();
        if ((await this.snapshot(section.scope)).version !== before.version)
          return outcome(
            'conflict',
            'Existing memory changed during consolidation; preview and retry the source.',
          );
        await assertCommit();
        if (proposal.decision === 'conflict')
          return outcome('conflict', proposal.reason);
        if (proposal.decision !== 'new') {
          const result = outcome(
            proposal.decision === 'skip' ? 'skipped' : 'duplicate',
            proposal.reason,
          );
          ledger[key] = {
            batchId,
            phase: 'committed',
            outputs: [],
            stage: '',
            outcome: result,
          };
          await writeJson(ledgerPath, ledger);
          return result;
        }
        // 【補足】提案文書の検証と重複除去。各文書について:
        //   - ネイティブ形式としてパースできるか、ユーザースコープなら type が user/feedback か
        //   - 本文が過去のインポート出力と同一なら、その出力が改変・削除されていないか確認
        //     （ユーザーが消した知識を再作成しないため。改変・削除されていれば conflict）
        //   - 既存メモリー・同じ提案内の文書と本文が同じならスキップ
        const documents: string[] = [];
        for (const content of new Set(proposal.documents)) {
          const parsed = parseAutoMemoryTopicDocument('import.md', content);
          if (!parsed) throw new Error('Invalid native memory.');
          if (
            section.scope === 'user' &&
            parsed.type !== 'user' &&
            parsed.type !== 'feedback'
          )
            throw new Error(
              'Project knowledge cannot be imported into user memory.',
            );
          const bodyDigest = digest(parsed.body.trim());
          for (const [sourceId, record] of Object.entries(ledger)) {
            if (
              record.outputs.some((output) => output.bodyDigest === bodyDigest)
            ) {
              // Publication renames the stage into this directory, so an
              // intent that never created it imported nothing.
              // 公開処理は stage をこのディレクトリへ rename するので、
              // ディレクトリを作らなかった intent は何もインポートしていない。
              if (
                record.phase === 'intent' &&
                !(await exists(path.join(root, 'imported', sourceId)))
              )
                continue;
              for (const output of record.outputs) {
                const file = await resolveTrustedMemoryFile(
                  root,
                  getMemoryRootTrustedAnchor(root),
                  output.relativePath,
                );
                if (
                  !file ||
                  digest(await fs.readFile(file, 'utf8')) !== output.digest
                )
                  return outcome(
                    'conflict',
                    'Previously edited or forgotten imported knowledge cannot be recreated.',
                  );
              }
            }
          }
          if (
            before.existing.some(
              (existing) =>
                parseAutoMemoryTopicDocument(
                  'existing.md',
                  existing.content,
                )?.body.trim() === parsed.body.trim(),
            )
          )
            continue;
          if (
            !documents.some(
              (existing) =>
                parseAutoMemoryTopicDocument(
                  'new.md',
                  existing,
                )?.body.trim() === parsed.body.trim(),
            )
          )
            documents.push(content);
        }
        if (!documents.length) {
          const result = outcome(
            'duplicate',
            'All proposed knowledge already exists.',
          );
          ledger[key] = {
            batchId,
            phase: 'committed',
            outputs: [],
            stage: '',
            outcome: result,
          };
          await writeJson(ledgerPath, ledger);
          return result;
        }
        // 【補足】stage（ランタイム側の一時ディレクトリ）に文書を 0.md, 1.md... として書く。
        // 前回の残骸があれば削除してから作り直す。flag 'wx' で既存ファイルの上書きを防ぐ。
        const stageName = `stage-${key}`;
        const stage = path.join(scopeState, stageName);
        if (await exists(stage)) {
          await privateDirectory(stage, this.base);
          await fs.rm(stage, { recursive: true });
        }
        await privateDirectory(stage, this.base);
        const outputs: LedgerRecord['outputs'] = [];
        for (const [index, content] of documents.entries()) {
          const filename = `${index}.md`;
          await fs.writeFile(path.join(stage, filename), content, {
            flag: 'wx',
            mode: 0o600,
          });
          outputs.push({
            relativePath: `imported/${key}/${filename}`,
            digest: digest(content),
            bodyDigest: digest(
              parseAutoMemoryTopicDocument('import.md', content)!.body.trim(),
            ),
          });
        }
        const result = {
          ...outcome('added', proposal.reason),
          refs: outputs.map(
            (output) => `${section.scope}:${output.relativePath}`,
          ),
        };
        // 【補足】公開前に intent を台帳へ記録する（ここで落ちても次回は経路 (A) で公開を再開できる）。
        ledger[key] = {
          batchId,
          phase: 'intent',
          outputs,
          stage: stageName,
          memoryVersion: before.version,
          outcome: result,
        };
        await writeJson(ledgerPath, ledger);
        signal.throwIfAborted();
        this.options.assertActive();
        await privateDirectory(path.join(root, 'imported'), this.base);
        signal.throwIfAborted();
        this.options.assertActive();
        if ((await this.snapshot(section.scope)).version !== before.version) {
          await discardUnpublishedIntent(stage);
          return outcome(
            'conflict',
            'Existing memory changed before publication.',
          );
        }
        await assertCommit();
        heldLocks.getStore()?.throwIfAborted();
        // 【補足】ディレクトリごとの rename で一括公開（アトミック）。その後台帳を committed にし、
        // 新しい文書が想起（recall）対象になるよう索引を再構築する。
        await fs.rename(stage, path.join(root, 'imported', key));
        ledger[key].phase = 'committed';
        await writeJson(ledgerPath, ledger);
        await rebuildAutoMemoryIndexAtRoot(root, section.scope);
        return result;
      },
      signal,
    );
  }
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: search_memory ツール（ToolNames.SEARCH_MEMORY）の宣言と実行ラッパー。
// 自動メモリ（auto memory、過去のセッションで蓄積されたメモ）を 3 つのモードで参照する:
//   - fetch  : メモリツリーからコピーした ref を指定して本文を取得（長い本文は cursor で続きを取得）
//   - search : キーワードで本文・メタデータを検索
//   - explore: カテゴリ単位で概要（ツリー）を一覧
// 検索ロジック本体は packages/core/src/memory/search-memory.ts の executeSearchMemory() にあり、
// このファイルは「同じターンでの重複リクエスト防止」と「会話履歴に既に入っている本文範囲（coverage）の
// 並行安全な書き戻し」を担当する。packages/core/src/config/config.ts の createToolRegistry() で登録される。
import type { Config } from '../config/config.js';
import { logMemorySearch, MemorySearchEvent } from '../telemetry/index.js';
import {
  executeSearchMemory,
  isRangeCovered,
  type MemoryBodyCoverage,
  type SearchMemoryToolResult,
  type SearchMemoryToolParams,
} from '../memory/search-memory.js';
import {
  AUTO_MEMORY_SCOPES,
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_UNCATEGORIZED,
} from '../memory/types.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';

class SearchMemoryToolInvocation extends BaseToolInvocation<
  SearchMemoryToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SearchMemoryToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Search memory (${this.params.mode})`;
  }

  // 【補足】実行の流れ:
  // 1. メモリ想起モードが 'structured' でなければ（旧来のメモリ方式なら）実行を拒否する。
  // 2. fetch 以外は、同一ターン内で同じ内容（シグネチャ）のリクエストを 1 回に制限する。2 回目は
  //    duplicateRequest の警告 JSON を返す（モデルが同じ検索を繰り返すループを防ぐ【推測】）。
  // 3. MemoryManager が持つ共有状態（履歴内の本文の版・範囲・使い切った ref）を複製して executeSearchMemory() に渡す。
  // 4. 成功したら、この呼び出し自身が書き込んだ差分だけを共有状態へマージする（下記の各 forEach）。
  //    失敗時は確保したシグネチャを解放して例外を再送出する（ツール基盤がエラー結果に変換する）。
  // 5. モデルには結果の JSON 全体を、UI には 1 行の要約を返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (this.config.getMemoryRecallMode() !== 'structured') {
      const message =
        'search_memory is unavailable while the legacy memory protocol is active.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_DENIED },
      };
    }
    const memoryManager = this.config.getMemoryManager();
    const signature = searchMemoryRequestSignature(this.params);
    const claimed =
      this.params.mode !== 'fetch' &&
      memoryManager.claimSearchMemoryRequestForCurrentTurn(signature);
    if (this.params.mode !== 'fetch' && !claimed) {
      const content = JSON.stringify(
        {
          mode: this.params.mode,
          duplicateRequest: true,
          warning:
            'An identical search_memory request is in progress or was already attempted this turn. Check its result; if it failed, retry after that failure instead of assuming a previous result exists.',
        },
        null,
        2,
      );
      return { llmContent: content, returnDisplay: content };
    }
    const bodyPresentVersions = memoryManager.getBodyPresentVersionsInHistory();
    const bodyCoverage = memoryManager.getBodyCoverageInHistory();
    const exhaustedBodyRefs =
      memoryManager.getExhaustedBodyRefsForCurrentTurn();
    // Execute against per-call copies and merge only on success. Restoring a
    // before-snapshot into the shared collections on failure would also wipe
    // a concurrent sibling call's already-committed reads (search_memory is
    // Kind.Fetch and runs concurrently).
    // 呼び出しごとの複製に対して実行し、成功したときだけマージする。失敗時に共有コレクションへ実行前の
    // スナップショットを書き戻すと、並行して動いている兄弟呼び出しが既に確定させた読み取りまで消してしまう
    // （search_memory は Kind.Fetch なので並行実行される）。
    // 【補足】`structuredClone` は Node.js/ブラウザ標準のディープコピー関数。Map の値オブジェクト（ranges 配列等）
    // まで複製するので、呼び出し中の変更が共有状態に漏れない。`new Map(m)` / `new Set(s)` は浅いコピー。
    const callBodyPresentVersions = new Map(bodyPresentVersions);
    const callBodyCoverage = structuredClone(bodyCoverage);
    const callExhaustedBodyRefs = new Set(exhaustedBodyRefs);
    // Pre-call snapshots detect which entries the call itself wrote; only
    // those are committed back. Replaying the whole pre-call state would
    // resurrect entries a mid-call eviction (memory-pressure compaction)
    // deliberately cleared, and the next read would claim an evicted body is
    // still available.
    // 実行前のスナップショットで、この呼び出し自身がどのエントリを書き込んだかを検出し、それだけを
    // 書き戻す。実行前の状態全体を再適用すると、呼び出し中の追い出し（eviction、メモリ逼迫時の圧縮）が
    // 意図的に消したエントリが復活し、次の読み取りが「追い出された本文はまだ利用可能だ」と主張してしまう。
    const preCallBodyPresentVersions = new Map(bodyPresentVersions);
    const preCallBodyCoverage = structuredClone(bodyCoverage);
    const preCallExhaustedBodyRefs = new Set(exhaustedBodyRefs);
    let result: SearchMemoryToolResult;
    try {
      result = await executeSearchMemory(this.params, {
        projectRoot: this.config.getProjectRoot(),
        projectMemoryOwner: this.config.getProjectMemoryOwner?.(),
        abortSignal: signal,
        teamMemoryEnabled: this.config.getTeamMemoryEnabled?.() ?? false,
        trustedProject: this.config.isTrustedFolder?.() ?? false,
        bodyPresentVersions: callBodyPresentVersions,
        bodyCoverage: callBodyCoverage,
        exhaustedBodyRefs: callExhaustedBodyRefs,
        onComplete: (observation) => {
          logMemorySearch(
            this.config,
            new MemorySearchEvent({
              mode: observation.mode,
              docs_scanned: observation.docsScanned,
              results_returned: observation.resultsReturned,
              duration_ms: observation.durationMs,
            }),
          );
        },
      });
      signal.throwIfAborted();
    } catch (error) {
      if (claimed) {
        memoryManager.releaseSearchMemoryRequestForCurrentTurn(signature);
      }
      throw error;
    }
    // 【補足】(a) 本文範囲（coverage）のマージ。ref ごとに:
    //   - 呼び出し前と同一なら何もしない。
    //   - 共有側に無い / 共有側の版が古い → この呼び出しが追加した範囲だけで置き換える。
    //   - 共有側の版が新しい → 古い情報で上書きしない。
    //   - 同じ版 → この呼び出しが追加した範囲を共有側に和集合として足す。
    callBodyCoverage.forEach((coverage, ref) => {
      const before = preCallBodyCoverage.get(ref);
      if (before !== undefined && sameBodyCoverage(before, coverage)) return;
      const live = bodyCoverage.get(ref);
      // The call's entry was cloned from the pre-call snapshot, so it
      // carries ranges this call never read. Only the windows the call
      // itself added may be committed, in every branch: when the live entry
      // vanished mid-call (memory-pressure eviction) those inherited ranges
      // were cleared on purpose, and when a sibling re-committed the entry
      // at the same version, unioning the inherited ranges back would
      // resurrect the evicted windows — later reads would claim an evicted
      // body is still in history.
      // この呼び出しのエントリは実行前スナップショットから複製されたものなので、この呼び出しが読んでいない
      // 範囲も持っている。どの分岐でも、確定させてよいのはこの呼び出し自身が追加した範囲だけである:
      // 呼び出し中に共有側のエントリが消えた場合（メモリ逼迫による追い出し）、引き継いだ範囲は意図的に
      // 消されたものだし、兄弟呼び出しが同じ版でエントリを確定し直した場合、引き継いだ範囲を和集合で戻すと
      // 追い出されたウィンドウが復活してしまう — 後の読み取りが、追い出された本文がまだ履歴にあると主張することになる。
      const addedRanges =
        before !== undefined &&
        before.version === coverage.version &&
        before.total === coverage.total
          ? coverage.ranges.filter(
              (range) =>
                !before.ranges.some(
                  (b) => b.start === range.start && b.end === range.end,
                ),
            )
          : coverage.ranges;
      if (!live || live.version < coverage.version) {
        bodyCoverage.set(ref, { ...coverage, ranges: addedRanges });
        return;
      }
      if (live.version > coverage.version) {
        // A concurrent sibling committed coverage for a newer file version;
        // this call's stale snapshot entry must not downgrade it.
        // 並行する兄弟呼び出しが、より新しいファイル版の範囲を確定させている。
        // この呼び出しの古いスナップショットのエントリで、それを古い版に戻してはならない。
        return;
      }
      // Same file version: union this call's own windows into the live entry
      // so a concurrent sibling's already-committed windows survive this
      // call's write-back of its stale snapshot.
      // 同じファイル版: この呼び出し自身のウィンドウを共有側のエントリに和集合で加え、並行する兄弟呼び出しが
      // 既に確定させたウィンドウが、この呼び出しの古いスナップショットの書き戻しで失われないようにする。
      for (const range of addedRanges) {
        if (
          !live.ranges.some(
            (liveRange) =>
              liveRange.start === range.start && liveRange.end === range.end,
          )
        ) {
          live.ranges.push(range);
        }
      }
      live.ranges.sort((a, b) => a.start - b.start);
    });
    // 【補足】(b) 「本文全体が履歴にある」という版情報のマージ。マージ後の coverage が本文全体（0〜total）を
    // 覆っている場合に限り、共有側の版を進める。
    callBodyPresentVersions.forEach((version, ref) => {
      // Commit only what the call itself wrote: replaying untouched pre-call
      // entries would resurrect state a mid-call eviction cleared on purpose.
      // この呼び出し自身が書いたものだけを確定する: 触れていない実行前のエントリを再適用すると、
      // 呼び出し中の追い出しが意図的に消した状態が復活してしまう。
      if (preCallBodyPresentVersions.get(ref) === version) return;
      // The "whole body is present" claim must rest on the coverage that
      // survived the merge above, not on the call's clone: a mid-call
      // eviction strips the inherited ranges, and committing the claim anyway
      // would make every later fetch return alreadyAvailable with no content.
      // 「本文全体が存在する」という主張は、この呼び出しの複製ではなく、上のマージを生き残った coverage に
      // 基づかなければならない: 呼び出し中の追い出しは引き継いだ範囲を取り除くので、それでも主張を確定させると、
      // 以降のすべての fetch が内容なしの alreadyAvailable を返すようになってしまう。
      const merged = bodyCoverage.get(ref);
      if (
        !merged ||
        merged.version !== version ||
        !isRangeCovered(merged.ranges, { start: 0, end: merged.total })
      ) {
        return;
      }
      const live = bodyPresentVersions.get(ref);
      if (live === undefined || live < version) {
        bodyPresentVersions.set(ref, version);
      }
    });
    // 【補足】(c) このターンで読み取り予算を使い切った ref の記録。この呼び出しで新たに使い切り、かつ
    // その範囲がマージ後の coverage に実際に含まれている場合だけ共有側に追加する。
    callExhaustedBodyRefs.forEach((ref) => {
      const claimedCoverage = callBodyCoverage.get(ref);
      const merged = bodyCoverage.get(ref);
      if (
        !preCallExhaustedBodyRefs.has(ref) &&
        claimedCoverage &&
        merged &&
        merged.version === claimedCoverage.version &&
        claimedCoverage.ranges.every((range) =>
          isRangeCovered(merged.ranges, range),
        )
      ) {
        exhaustedBodyRefs.add(ref);
      }
    });
    const content = JSON.stringify(result, null, 2);
    return {
      llmContent: content,
      // The model gets the full JSON; the transcript shows a one-line
      // summary — a fetch body can be tens of thousands of characters.
      // モデルには完全な JSON を渡し、トランスクリプトには 1 行の要約を表示する — fetch の本文は数万文字になり得るため。
      returnDisplay: summarizeSearchMemoryResult(result),
    };
  }
}

// 【補足】2 つの coverage が版・総サイズ・範囲の並びまで完全に同じかを比較する。
function sameBodyCoverage(
  a: MemoryBodyCoverage,
  b: MemoryBodyCoverage,
): boolean {
  return (
    a.version === b.version &&
    a.total === b.total &&
    a.ranges.length === b.ranges.length &&
    a.ranges.every((range, index) => {
      const other = b.ranges[index];
      return other?.start === range.start && other?.end === range.end;
    })
  );
}

// 【補足】UI（トランスクリプト）向けの 1 行要約を作る。result.mode で分岐すると、TypeScript の
// 判別可能ユニオンにより各分岐で result の型（fetch/search/explore の結果型）が自動的に絞り込まれる。
function summarizeSearchMemoryResult(result: SearchMemoryToolResult): string {
  if (result.mode === 'fetch') {
    const fetched = result.results.filter(
      (entry) => entry.content !== undefined,
    );
    const chars = fetched.reduce(
      (total, entry) => total + (entry.content?.length ?? 0),
      0,
    );
    const parts = [
      `Fetched ${result.results.length} memory ${
        result.results.length === 1 ? 'body' : 'bodies'
      }`,
    ];
    if (chars > 0) {
      parts.push(`${chars.toLocaleString('en-US')} chars`);
    }
    const alreadyAvailable = result.results.length - fetched.length;
    if (alreadyAvailable > 0) {
      parts.push(`${alreadyAvailable} already available`);
    }
    if (result.missingRefs && result.missingRefs.length > 0) {
      parts.push(`${result.missingRefs.length} missing`);
    }
    return parts.join(', ');
  }
  if (result.mode === 'search') {
    return `Found ${result.results.length} matching ${
      result.results.length === 1 ? 'memory' : 'memories'
    }`;
  }
  // A bare explore call ({mode:'explore'} with no branches) returns the
  // router — one entry per category — and an empty branches array; count
  // that shape instead of reporting zero categories.
  // branches を指定しない素の explore 呼び出し（{mode:'explore'}）はルーター（カテゴリごとに 1 エントリ）と
  // 空の branches 配列を返す。カテゴリ 0 件と報告するのではなく、その形を数える。
  if (result.branches.length === 0) {
    const router = result.router ?? [];
    const entries = router.reduce(
      (total, category) => total + category.total,
      0,
    );
    return `Listed ${router.length} memory categories (${entries} entries)`;
  }
  return `Listed ${result.branches.length} memory categories (${result.branches.reduce(
    (total, branch) => total + branch.leaves.length,
    0,
  )} entries)`;
}

// 【補足】重複リクエスト判定用のシグネチャ。モードごとに結果に影響するパラメータだけを JSON 文字列化する。
// MemoryManager.claimSearchMemoryRequestForCurrentTurn() のキーとして使われる（fetch は重複判定の対象外）。
function searchMemoryRequestSignature(params: SearchMemoryToolParams): string {
  if (params.mode === 'fetch') {
    return JSON.stringify({
      mode: params.mode,
      refs: params.refs,
      cursor: params.cursor,
    });
  }
  if (params.mode === 'search') {
    return JSON.stringify({
      mode: params.mode,
      keywords: params.keywords,
      scopes: params.scopes,
      categories: params.categories,
      limit: params.limit,
    });
  }
  return JSON.stringify({
    mode: params.mode,
    scopes: params.scopes,
    branches: params.branches?.map((branch) => ({
      category: branch.category,
      cursor: branch.cursor,
    })),
    limitPerBranch: params.limitPerBranch,
  });
}

// 【補足】パラメータの JSON Schema。モードごとに使える項目が異なるが、スキーマでは表現しきれないため
// validateToolParamValues() で組み合わせを検査している。`as const` で各値をリテラル型として固定している。
const SEARCH_MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      enum: ['fetch', 'search', 'explore'],
      description: 'mode',
    },
    refs: {
      type: 'array',
      description:
        'fetch only: exact opaque refs copied from the tree/results, e.g. project:project/compaction-pipeline.md',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 5,
    },
    cursor: {
      type: 'string',
      description:
        'fetch only: cursor returned for the sole ref; copy the returned continuation',
    },
    keywords: {
      type: 'array',
      description: 'search only: 1-5 terms, phrases, or identifiers',
      items: { type: 'string', maxLength: 64 },
      minItems: 1,
      maxItems: 5,
    },
    scopes: {
      type: 'array',
      description: 'search/explore only: visible memory scopes',
      items: { type: 'string', enum: [...AUTO_MEMORY_SCOPES] },
      minItems: 1,
    },
    categories: {
      type: 'array',
      description: 'search only: category filters',
      items: {
        type: 'string',
        enum: [...AUTO_MEMORY_TREE_CATEGORIES, AUTO_MEMORY_UNCATEGORIZED],
      },
      minItems: 1,
    },
    limit: {
      type: 'integer',
      description: 'search only: result limit',
      minimum: 1,
      maximum: 5,
    },
    branches: {
      type: 'array',
      description: 'explore only: category branches',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: [...AUTO_MEMORY_TREE_CATEGORIES, AUTO_MEMORY_UNCATEGORIZED],
          },
          cursor: {
            type: 'string',
          },
        },
        required: ['category'],
        additionalProperties: false,
      },
    },
    limitPerBranch: {
      type: 'integer',
      description: 'explore only: leaf limit per branch',
      minimum: 1,
      maximum: 20,
    },
  },
  required: ['mode'],
  additionalProperties: false,
} as const;

const SEARCH_MEMORY_DESCRIPTION =
  'Use visible memory metadata when sufficient. Fetch exact refs copied from the memory tree; search terms or phrases when the ref or relevant body section is unknown; explore categories for an overview. Continue a truncated body with fetch using its returned ref and cursor.';

export class SearchMemoryTool extends BaseDeclarativeTool<
  SearchMemoryToolParams,
  ToolResult
> {
  // 【補足】出力の文字数上限を無限大にして、スケジューラー側での切り詰めを無効にする。本文の長さは
  // executeSearchMemory 側の cursor（続き取得）で制御しているため【推測】。
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  constructor(private readonly config: Config) {
    super(
      ToolNames.SEARCH_MEMORY,
      ToolDisplayNames.SEARCH_MEMORY,
      SEARCH_MEMORY_DESCRIPTION,
      Kind.Fetch,
      SEARCH_MEMORY_SCHEMA,
      true,
      false,
      false,
      false,
      // 【補足】上の 4 つの位置引数は isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=false
      // （初期のツール一覧に常に含める）, alwaysLoad=false。最後は tool_search 用の searchHint。
      'memory recall fetch search explore overview category',
    );
  }

  // 【補足】モードごとに必須項目と、そのモードでは使えない項目を検査する。`'x' in params` は
  // プロパティの存在確認（値が undefined でもキーがあれば true）。スキーマに無い query もここで明示的に拒否している。
  protected override validateToolParamValues(
    params: SearchMemoryToolParams,
  ): string | null {
    if (params.mode === 'fetch') {
      if (!Array.isArray(params.refs) || params.refs.length === 0) {
        return 'fetch requires refs.';
      }
      if (params.cursor && params.refs.length !== 1) {
        return 'fetch cursor requires exactly one ref.';
      }
      if (
        'query' in params ||
        'keywords' in params ||
        'scopes' in params ||
        'categories' in params ||
        'limit' in params ||
        'branches' in params ||
        'limitPerBranch' in params
      ) {
        return 'fetch only accepts refs and optional cursor.';
      }
      return null;
    }
    if (params.mode === 'search') {
      if (!Array.isArray(params.keywords) || params.keywords.length === 0) {
        return 'search requires keywords.';
      }
      if (
        'query' in params ||
        'refs' in params ||
        'cursor' in params ||
        'branches' in params ||
        'limitPerBranch' in params
      ) {
        return 'search accepts keywords, scopes, categories, and limit.';
      }
      return null;
    }
    if (params.mode === 'explore') {
      if (
        'refs' in params ||
        'cursor' in params ||
        'query' in params ||
        'keywords' in params ||
        'categories' in params ||
        'limit' in params
      ) {
        return 'explore accepts scopes, branches, and limitPerBranch.';
      }
      return null;
    }
    return 'Invalid search_memory mode.';
  }

  protected createInvocation(
    params: SearchMemoryToolParams,
  ): ToolInvocation<SearchMemoryToolParams, ToolResult> {
    return new SearchMemoryToolInvocation(this.config, params);
  }
}

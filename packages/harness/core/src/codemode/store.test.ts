/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode の store（スクリプトから store(key, value) / load(key) で使う
// エージェントごとの小さな JSON キーバリューストア）の単体テスト。対象は
// - store.ts の CodeModeStore（commit / snapshot）と、トランスクリプトから書き込み差分を集める
//   storeWritesOf() / storeWritesOnChain()
// - session.ts の loadStore()（owner・セッション・エージェント単位のキャッシュと永続状態の復元）
// 永続化はイベントソーシング的で、成功したスクリプトの書き込み差分（StoreWrite[]）が CodeMode の
// ツール結果（toolUseResult.storeWrites）としてトランスクリプトに残り、復元時にそれを古い順に再生する。
// このため「会話の圧縮（Compact）後も復元できるか」「壊れた差分や中断された読み込みに耐えるか」が重要になる。
import { describe, expect, it, vi } from 'vitest';
import { CodeModeStore, storeWritesOf, storeWritesOnChain } from './store.js';
import { loadStore } from './session.js';
import { STORE_LIMITS, type StoreWrite } from './types.js';
import type { ActiveConversation } from '../config/config.js';
import type { TranscriptMessage } from '../protocol/transcript/entry.js';
import type {
  AssistantMessage,
  Message,
  SystemMessage,
} from '../protocol/transcript/message.js';
import {
  createToolResultMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { TranscriptRepository } from '../services/transcript/repository.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】テスト用のヘルパー群。
// resultMessage: tool_result を results 個含むユーザーメッセージ（ツール結果メッセージ）を作る。
// toolUseResult はツール固有の付加情報（side channel）で、CodeMode はここに storeWrites を載せる。
// 型を厳密に満たすのは手間なので `as unknown as TranscriptMessage` で強制キャストしている
// （TS では無関係な型へ直接 as できないため、一度 unknown を経由する）。
const resultMessage = (toolUseResult: unknown, results = 1) =>
  ({
    type: 'user',
    message: {
      role: 'user',
      content: Array.from({ length: results }, () => ({ type: 'tool_result' })),
    },
    toolUseResult,
  }) as unknown as TranscriptMessage;
// 【補足】CodeMode のツール結果（type: 'code_mode'）の形を作る。
const codeModeResult = (storeWrites: StoreWrite[]) => ({
  type: 'code_mode',
  storeWrites,
});

// 【補足】永続化元（ActiveConversation）のフェイク。readChain() は与えた差分を CodeMode の結果メッセージ
// として返す vi.fn() なので、呼び出し回数（= トランスクリプトを読み直した回数）を検証できる。
// revision は会話の版番号で、bump() で進めるとキャッシュが失効して再読込されるはず。
// `satisfies ActiveConversation` は「型に合っているかは検査するが、変数の型は推論結果のまま」に
// する TS の構文。これにより source.readChain を vi.fn() の型（mock 用メソッド付き）として扱える。
function persistence(deltas: StoreWrite[][]) {
  let revision = 0;
  const readChain = vi.fn(async () =>
    deltas.map((writes) => resultMessage(codeModeResult([...writes]))),
  );
  const source = {
    revision: () => revision,
    readChain,
  } satisfies ActiveConversation;
  return { source, bump: () => revision++ };
}

// 【補足】CodeMode ツールを呼び出すアシスタントメッセージ（tool_use ブロック付き）を作る。
// usage などはスキーマ上必須なので、ダミー値で埋めている。
function assistantCalling(toolUseId: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: '',
        iterations: [],
        speed: 'standard',
      },
      content: [
        {
          type: 'tool_use',
          id: toolUseId,
          name: 'CodeMode',
          input: { code: 'store("k", 1);' },
        },
      ],
      container: null,
      context_management: null,
    },
  } as AssistantMessage;
}

describe('CodeMode store', () => {
  // 【補足】会話の圧縮（Compact）を跨いでも store が復元できることを、実ファイル（JSONL）で検証する。
  // 手順:
  // 1. 一時ディレクトリに session.jsonl を書く。内容は
  //    ユーザー発話 → CodeMode 呼び出し → store 書き込みを含むツール結果 → compact_boundary → 要約
  //    （boundary は parentUuid=null で新しいチェーンを始め、logicalParentUuid で旧チェーンにつながる）
  // 2. TranscriptRepository で、モデル向けビュー（runtime）と履歴ビュー（historical）を解決する
  // 3. モデル向けビューは圧縮で古い結果を失うので差分は空、履歴ビューからは差分が取れることを確認
  // store の復元は履歴ビューを読む必要がある（そうしないと Compact のたびに store が消える）。
  it('replays writes made before a Compact boundary from the historical chain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codemode-store-'));
    try {
      const file = join(dir, 'session.jsonl');
      const prompt = createUserMessage('remember k');
      const call = assistantCalling('toolu_store');
      const result = createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_store',
            content: '[completed]',
            is_error: false,
            toolUseResult: codeModeResult([{ key: 'k', value: 1 }]),
          },
        ],
        call.uuid,
      );
      const boundary: SystemMessage = {
        type: 'system',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isCompactSummary: true,
      };
      const summary = createUserMessage('summary');
      summary.isCompactSummary = true;
      const entry = (
        message: Message,
        parentUuid: string | null,
        extra: Partial<TranscriptMessage> = {},
      ) =>
        JSON.stringify({
          ...message,
          parentUuid,
          isSidechain: false,
          cwd: dir,
          sessionId: 'session-1',
          userType: 'external',
          version: '1.0.0',
          ...extra,
        });
      await writeFile(
        file,
        [
          entry(prompt, null),
          entry(call, prompt.uuid),
          entry(result, call.uuid),
          entry(boundary, null, { logicalParentUuid: result.uuid }),
          entry(summary, boundary.uuid),
        ].join('\n') + '\n',
      );
      const repository = new TranscriptRepository();
      const runtime = await repository.resolveSession(file);
      const historical = await repository.resolveSession(file, {
        view: 'historical',
      });
      // The model-facing view loses the old result; the store reads the historical one.
      // モデル向けのビューでは古い結果が失われる。store は履歴ビューの方を読む。
      expect(storeWritesOnChain(runtime?.chain ?? [])).toEqual([]);
      expect(storeWritesOnChain(historical?.chain ?? [])).toEqual([
        [{ key: 'k', value: 1 }],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // 【補足】CodeModeStore.commit() の基本的な意味を検証する。
  // - 値は JSON のコピーとして保存される（commit 後に元の配列へ push しても中身は変わらない）
  // - snapshot() は取得時点のコピーで、後の commit の影響を受けない
  // - commit は渡したキーだけをマージし、無関係なキー（other）は上書きしない
  // - value: null は「null を保存」、value を省略した書き込みは「キーの削除」
  // - '__proto__' のような特殊なキーも、プロトタイプ汚染（prototype pollution）を起こさず
  //   通常の自身のプロパティとして保存される
  it('commits JSON copies and merges changed keys without overwriting unrelated state', () => {
    const store = new CodeModeStore();
    const value = { files: ['a'] };
    store.commit([{ key: 'first', value }]);
    value.files.push('b');
    const snapshot = store.snapshot();
    store.commit([{ key: 'other', value: 2 }]);
    store.commit([{ key: 'first', value: null }]);
    expect(snapshot).toEqual({ first: { files: ['a'] } });
    expect(store.snapshot()).toEqual({ first: null, other: 2 });
    store.commit([{ key: 'first' }]);
    expect(store.snapshot()).toEqual({ other: 2 });
    store.commit([{ key: '__proto__', value: 'safe' }]);
    expect(Object.hasOwn(store.snapshot(), '__proto__')).toBe(true);
  });

  // 【補足】commit はトランザクション的に「全件検証してから適用」することを検証する。
  // 1 件目（k=2）が正しくても、同じ commit 内に不正な書き込みがあれば全体が拒否され、k は 1 のまま。
  // 拒否される条件: 空キー / キーが長すぎる（keyChars 超）/ 合計サイズ超過（'中' は UTF-8 で 3 バイト
  // なので totalBytes/2 文字で上限を超える）/ キー数超過（既存の k と合わせて keys を超える）。
  it('validates an entire transaction before changing state', () => {
    const store = new CodeModeStore();
    store.commit([{ key: 'k', value: 1 }]);
    expect(() =>
      store.commit([
        { key: 'k', value: 2 },
        { key: '', value: 0 },
      ]),
    ).toThrow(/key/);
    expect(() =>
      store.commit([{ key: 'x'.repeat(STORE_LIMITS.keyChars + 1), value: 0 }]),
    ).toThrow(/key/);
    expect(() =>
      store.commit([
        { key: 'large', value: '中'.repeat(STORE_LIMITS.totalBytes / 2) },
      ]),
    ).toThrow(/size/);
    expect(() =>
      store.commit(
        Array.from({ length: STORE_LIMITS.keys }, (_, i) => ({
          key: `k${i}`,
          value: i,
        })),
      ),
    ).toThrow(/keys/);
    expect(store.snapshot()).toEqual({ k: 1 });
  });

  // 【補足】loadStore() が owner（Config オブジェクト）・セッション ID・エージェント ID ごとに
  // store を分離することを検証する。
  // - 同じ (owner, セッション) なら同じインスタンスを返す（キャッシュ）
  // - サブエージェント（'agent-1'）はメインと別の store
  // - セッションが s2 に変わった後、旧セッションのスクリプトが遅れて commit しても（old.commit）、
  //   新しいセッションの store には漏れない
  // - owner が別オブジェクトなら、同じセッション ID でも別の store
  it('isolates owners, sessions and agents including an old script finishing after reset', async () => {
    const owner = {};
    const old = await loadStore(owner, 's1');
    expect(await loadStore(owner, 's1')).toBe(old);
    expect(await loadStore(owner, 's1', 'agent-1')).not.toBe(old);
    const current = await loadStore(owner, 's2');
    old.commit([{ key: 'old', value: true }]);
    expect(current.snapshot()).toEqual({});
    expect(await loadStore({}, 's2')).not.toBe(current);
  });

  // 【補足】メインエージェントの store が永続化された差分から復元され、会話の revision が進むと
  // 読み直されることを検証する。
  // 差分の再生: [a=1, b=2] → [a 削除, bad=巨大値（サイズ超過で不正）] → [b=3]
  // 2 番目の差分は不正なので「a の削除」も含めて丸ごと無視され、結果は { a: 1, b: 3 } になる。
  // revision が同じ間は readChain は 1 回だけ（キャッシュ）、bump() 後は再読込で 2 回目になる。
  it('restores the main agent from persisted deltas and reloads on a new revision', async () => {
    const owner = {};
    const { source, bump } = persistence([
      [{ key: 'a', value: 1 }, { key: 'b', value: 2 }],
      [{ key: 'a' }, { key: 'bad', value: 'x'.repeat(STORE_LIMITS.totalBytes) }],
      [{ key: 'b', value: 3 }],
    ]);
    const store = await loadStore(owner, 's', undefined, source);
    // An invalid delta is skipped as a whole; later deltas still apply.
    // 不正な差分はまとめてスキップされるが、それ以降の差分は引き続き適用される。
    expect(store.snapshot()).toEqual({ a: 1, b: 3 });
    expect(await loadStore(owner, 's', undefined, source)).toBe(store);
    expect(source.readChain).toHaveBeenCalledTimes(1);

    bump();
    expect(await loadStore(owner, 's', undefined, source)).not.toBe(store);
    expect(source.readChain).toHaveBeenCalledTimes(2);
  });

  // 【補足】storeWritesOnChain() が会話チェーンから CodeMode の差分だけを順に集めることを検証する。
  // 1 つのメッセージに複数の tool_result がある場合、toolUseResult は配列になり、位置で対応付けられる
  // （2 番目のメッセージでは、2 つ目の要素が CodeMode の結果）。CodeMode 以外の結果は無視する。
  it('collects deltas from CodeMode results, including positional multi-result messages', () => {
    const later = [{ key: 'later', value: 2 }];
    expect(
      storeWritesOnChain([
        resultMessage(codeModeResult([{ key: 'k', value: 1 }])),
        resultMessage([{ type: 'text' }, codeModeResult(later)], 2),
        resultMessage({ type: 'text' }),
      ]),
    ).toEqual([[{ key: 'k', value: 1 }], later]);
  });

  // 【補足】storeWritesOf() は type: 'code_mode' かつ storeWrites を持つ結果からだけ差分を返す。
  // エラーで終わったスクリプト（storeWrites なし）や他ツールの結果、文字列は undefined。
  // 失敗したスクリプトの書き込みを復元時に再生しないための条件。
  it('reads committed writes only from CodeMode results', () => {
    const writes = [{ key: 'k', value: 1 }];
    expect(storeWritesOf({ type: 'code_mode', storeWrites: writes })).toBe(
      writes,
    );
    expect(storeWritesOf({ type: 'code_mode', status: 'error' })).toBeUndefined();
    expect(storeWritesOf({ type: 'other', storeWrites: writes })).toBeUndefined();
    expect(storeWritesOf('text')).toBeUndefined();
  });

  // 【補足】サブエージェントの store は永続化されず、プロセス内だけのものであることを検証する。
  // agentId を指定すると conversation を渡しても readChain は呼ばれず、空の store から始まる。
  // 【推測】トランスクリプト上の差分はメインエージェントのものなので、サブエージェントに混ぜないため。
  it('keeps subagent state process-local', async () => {
    const { source } = persistence([[{ key: 'main', value: 1 }]]);
    const store = await loadStore({}, 's', 'agent-1', source);
    expect(store.snapshot()).toEqual({});
    expect(source.readChain).not.toHaveBeenCalled();
  });

  // 【補足】トランスクリプトの読み込みに失敗したら、空の store で黙って続行せずエラーにし
  // （'Unable to restore ...'）、次のスクリプトでは再試行して正しく復元できることを検証する。
  // mockRejectedValueOnce で 1 回目の readChain だけを失敗させている。
  // 空で続行すると、次の commit で以前の状態が失われたように見えてしまうため。
  it('rejects unreadable persisted state and retries on the next script', async () => {
    const owner = {};
    const { source } = persistence([[{ key: 'k', value: 1 }]]);
    source.readChain.mockRejectedValueOnce(new Error('unreadable'));
    await expect(loadStore(owner, 's', undefined, source)).rejects.toThrow(
      'Unable to restore the persisted CodeMode store',
    );
    expect((await loadStore(owner, 's', undefined, source)).snapshot()).toEqual(
      {
        k: 1,
      },
    );
  });

  // 【補足】復元中に中断（abort）された場合の競合状態を検証する。
  // 1. 1 回目の readChain は、手動で解決するまで終わらない Promise（oldRead）を返すようにする
  // 2. AbortController で中断 → loadStore は 'cancelled' で reject される
  // 3. 次の loadStore は新しく読み直し（2 回目の readChain）、k=5 を復元。さらに k=6 を commit
  // 4. その後で古い読み込みが k=99 を含む結果で遅れて完了しても、現在の store（k=6）は上書きされない
  // 中断された古い I/O の結果を後から採用してしまうと、新しい状態が巻き戻るため。
  it('retries cancelled restoration without accepting its late result', async () => {
    const owner = {};
    const { source } = persistence([[{ key: 'k', value: 5 }]]);
    let release!: (chain: TranscriptMessage[]) => void;
    const oldRead = new Promise<TranscriptMessage[]>((resolve) => {
      release = resolve;
    });
    source.readChain.mockReturnValueOnce(oldRead);
    const controller = new AbortController();
    const pending = loadStore(owner, 's', undefined, source, controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    const current = await loadStore(owner, 's', undefined, source);
    expect(current.snapshot()).toEqual({ k: 5 });
    current.commit([{ key: 'k', value: 6 }]);
    release([resultMessage(codeModeResult([{ key: 'k', value: 99 }]))]);
    await oldRead;
    expect((await loadStore(owner, 's', undefined, source)).snapshot()).toEqual(
      { k: 6 },
    );
    expect(source.readChain).toHaveBeenCalledTimes(2);
  });
});

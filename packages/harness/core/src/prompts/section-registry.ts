/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Section 注册表与 Session 级缓存
 *
 * - systemPromptSection()         : 声明一个 section（第一次计算后缓存，直到 clear/compact）
 * - resolveSystemPromptSections() : 批量解析，应用缓存逻辑
 *
 * 每个 section 都是缓存型。随 turn 变化的内容不走 section——它们作为
 * attachment 进入对话历史，这样 section 缓存本身就不会破坏 prompt cache 前缀。
 *
 * 并发安全：每个 sessionId 拥有独立的缓存 Map，避免多并发会话污染彼此的静态 section。
 *
 * 参考：system-prompts/system-prompt-assembly.md §7
 *
 * 日本語
 * Section レジストリとセッション単位のキャッシュ
 *
 * - systemPromptSection()         : section を 1 つ宣言する（初回計算後、clear/compact までキャッシュ）
 * - resolveSystemPromptSections() : まとめて解決し、キャッシュ処理を適用する
 *
 * すべての section はキャッシュ型。ターンごとに変わる内容は section にしない。それらは
 * attachment（添付メッセージ）として会話履歴に入る。こうすることで section のキャッシュが
 * prompt cache の先頭部分（prefix）を壊さない。
 *
 * 並行安全性: sessionId ごとに独立したキャッシュ Map を持ち、同時に動く複数セッションが
 * 互いの静的 section を汚染しないようにしている。
 *
 * 【補足】このファイルの役割: system prompt を構成する各 section の文字列を、セッション単位で
 * メモ化（memoize）する。主な呼び出し元は ./system-prompt-assembler.ts の
 * SystemPromptAssembler.build()（解決）と clearCache()（無効化）。
 * 「prompt cache」は LLM プロバイダー側の機能で、前回と先頭が同一のプロンプトは
 * 再計算が省略され、応答が速く・安くなる。そのため system prompt は可能な限り
 * バイト単位で同じ文字列を出し続けることが重要。
 */

import type { SystemPromptSection, SectionComputeFn } from './types.js';

// ---------------------------------------------------------------------------
// Section 工厂
// （Section のファクトリ）
// ---------------------------------------------------------------------------

/**
 * 声明一个 section。第一次调用 compute() 后结果缓存到 session 结束（或显式清除）。
 *
 * 日本語
 * section を 1 つ宣言する。初回の compute() の結果は、セッション終了（または明示的な
 * クリア）までキャッシュされる。
 * 【補足】name はキャッシュキーとして使われる（assembler では `${id}@${version}[:${variant}]`）。
 */
export function systemPromptSection(
  name: string,
  compute: SectionComputeFn,
): SystemPromptSection {
  return { name, compute };
}

// ---------------------------------------------------------------------------
// Session 级缓存存储
// （セッション単位のキャッシュ保存領域）
// ---------------------------------------------------------------------------

/**
 * 每 session 的独立缓存（key = sessionId）。
 * 解决多并发会话共享状态导致的缓存污染问题。
 *
 * Lifecycle: entries are removed by clearSystemPromptSectionCache(sessionId).
 * Callers MUST call clearSystemPromptSectionCache when the session ends to avoid
 * a process-lifetime memory leak. There is no automatic eviction.
 *
 * 日本語
 * セッションごとに独立したキャッシュ（キー = sessionId）。
 * 複数の並行セッションが状態を共有することで起きるキャッシュ汚染を防ぐ。
 *
 * ライフサイクル: エントリは clearSystemPromptSectionCache(sessionId) で削除される。
 * 呼び出し側はセッション終了時に必ず clearSystemPromptSectionCache を呼ぶこと。
 * 呼ばないとプロセスが生きている間ずっとメモリリークになる。自動的な追い出し（eviction）はない。
 *
 * 【補足】構造は Map<sessionId, Map<sectionキャッシュキー, 本文 or null>> の 2 段。
 * モジュールスコープの変数なので、Java でいう static フィールドに相当する（プロセス内で共有）。
 */
const sessionCaches = new Map<string, Map<string, string | null>>();

/**
 * 获取或创建指定 sessionId 对应的 section 缓存。
 * （指定 sessionId の section キャッシュを取得する。なければ新規作成して登録する。）
 */
export function getOrCreateSessionCache(
  sessionId: string,
): Map<string, string | null> {
  let cache = sessionCaches.get(sessionId);
  if (!cache) {
    cache = new Map<string, string | null>();
    sessionCaches.set(sessionId, cache);
  }
  return cache;
}

/**
 * 清除指定 session 的 section 缓存（在 /clear 或 /compact 时调用）。
 * 原地清空并从 sessionCaches 移除该 session，确保所有持有引用的调用方立即看到空状态。
 *
 * 传入 sectionId 时只失效该 section 的所有变体（缓存键形如
 * `${id}@${version}[:${variant}]`，见 promptSectionCacheKey）。只有一个 section
 * 的输入变化时，全量清空会让下一轮重算全部 section——包括读文件系统的
 * memory.auto 等 section。
 *
 * 日本語
 * 指定セッションの section キャッシュをクリアする（/clear や /compact のときに呼ばれる）。
 * Map をその場で空にしたうえで sessionCaches から外すので、参照を保持している呼び出し側も
 * 即座に空の状態を見ることになる。
 *
 * sectionId を渡した場合は、その section の全バリアントだけを無効化する（キャッシュキーは
 * `${id}@${version}[:${variant}]` の形。promptSectionCacheKey 参照）。1 つの section の入力が
 * 変わっただけで全体をクリアすると、次のターンで全 section の再計算が走ってしまう
 * （ファイルシステムを読む memory.auto などの section も含めて）。
 *
 * 【補足】前方一致に `${sectionId}@` と '@' まで含めるのは、例えば 'memory' を渡したときに
 * 'memory.auto@1' まで誤って消さないようにするため。
 */
export function clearSystemPromptSectionCache(
  sessionId: string,
  sectionId?: string,
): void {
  const cache = sessionCaches.get(sessionId);
  if (!cache) return;
  if (sectionId === undefined) {
    cache.clear();
    sessionCaches.delete(sessionId);
    return;
  }
  const prefix = `${sectionId}@`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// 批量解析
// （一括解決）
// ---------------------------------------------------------------------------

/**
 * 折叠多余空行并去除首尾空白。在写入缓存前归一化，命中缓存时就无需再跑一遍
 * 正则——否则每个 turn 都要在约 40KB 文本上重复扫描出字节相同的结果。
 *
 * 日本語
 * 3 行以上連続する改行を 2 行に畳み、前後の空白を取り除く。キャッシュに書き込む前に正規化
 * しておくことで、キャッシュヒット時に正規表現を再実行せずに済む。そうしないと毎ターン
 * 約 40KB のテキストを走査して、毎回バイト単位で同じ結果を作ることになる。
 * 【補足】正規化後に空文字になった場合は null を返し、「この section は無い」扱いにする。
 */
function normalizeSectionText(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.replace(/\n{3,}/g, '\n\n').trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * 解析 section 数组，应用缓存逻辑：
 * - 缓存命中 → 直接返回缓存值
 * - 未命中   → compute()，归一化后写入缓存并返回
 *
 * 返回值已归一化：null 表示该 section 不存在或渲染为空。
 *
 * 日本語
 * section の配列を解決し、キャッシュ処理を適用する:
 * - キャッシュヒット → キャッシュ値をそのまま返す
 * - ミス           → compute() を実行し、正規化してキャッシュに書き込んでから返す
 *
 * 戻り値は正規化済み。null はその section が存在しないか、描画結果が空であることを示す。
 *
 * 【補足】Promise.all で全 section を並行に計算する（ファイル読み込みなど非同期の section が
 * あるため）。戻り値の配列は入力 sections と同じ順番・同じ長さで、呼び出し元
 * （SystemPromptAssembler.build）はインデックスで descriptor と対応付けている。
 * null もキャッシュされる（cache.has で判定）ので、「空だった」結果も再計算されない。
 *
 * @param sections - 要解析的 section 列表（解決対象の section 一覧）
 * @param sessionId - session 标识符，用于 per-session 缓存隔离（セッション識別子。セッション単位のキャッシュ分離に使う）
 */
export async function resolveSystemPromptSections(
  sections: SystemPromptSection[],
  sessionId: string,
): Promise<Array<string | null>> {
  const cache = getOrCreateSessionCache(sessionId);

  return Promise.all(
    sections.map(async (s) => {
      if (cache.has(s.name)) {
        return cache.get(s.name) ?? null;
      }
      const value = normalizeSectionText(await s.compute());
      cache.set(s.name, value);
      return value;
    }),
  );
}

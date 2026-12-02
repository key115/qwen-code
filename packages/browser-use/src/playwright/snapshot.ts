/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ページの DOM スナップショット（アクセシビリティツリーをテキスト化したもの）
// の取得と、スナップショット内の参照 ID（ref、例: "e12" や iframe 内の "f1e3"）から
// Playwright の Locator を引き当てる処理。
// 呼び出し元:
//   - packages/browser-use/src/playwright/playwright-runtime.ts の 'playwright.domSnapshot' コマンド
//   - packages/browser-use/src/playwright/input-operations.ts の 'dom_cua.get_visible_dom' と
//     node_id 指定の操作（snapshotRefLocator()）
// モデルはスナップショットのテキストを読み、[ref=e12] のような ID を指定してクリック等を行う。
import type { Locator } from 'playwright-core';

import { BrowserRuntimeError } from '../core/errors.js';
import { SNAPSHOT_REF_PATTERN } from '../core/primitives.js';
import type { TabState } from './runtime-state.js';

export async function snapshotTab(tab: TabState): Promise<string> {
  const raw = await tab.page.ariaSnapshot({ mode: 'ai' });
  const text = truncateLines(raw, 20_000);
  // Playwright re-issues e1…eN from zero on every new document, so a ref is
  // valid only while the snapshot that emitted it is current. Record what
  // the returned (post-truncation) text actually carries; the session's
  // main-frame navigation observer clears the set.
  //
  // 日本語
  // Playwright は新しい文書（document）ごとに e1…eN をゼロから振り直すため、ref が有効なのは
  // それを発行したスナップショットが最新である間だけである。実際に返す（切り詰め後の）テキストに
  // 含まれている ref を記録しておく。セッション側のメインフレーム遷移の監視
  // （playwright-session.ts の framenavigated ハンドラ）がこの集合をクリアする。
  // 【補足】ariaSnapshot({ mode: 'ai' }) は Playwright の AI 向けアクセシビリティスナップショット。
  // 20,000 文字を超える場合は truncateLines() で行単位に切り詰める。
  tab.snapshotRefs = collectRefs(text);
  return text;
}

// 【補足】ref から Locator を得る。次のいずれかなら INVALID_LOCATOR エラーにする:
//   - ref の形式が不正 / 最新スナップショットで発行されていない（ページ遷移後の古い ref など）
//   - `aria-ref=` セレクタで一致する要素がちょうど 1 個でない
// これにより、古い ref で別の要素を誤って操作することを防ぐ。
export async function snapshotRefLocator(
  tab: TabState,
  ref: string,
): Promise<Locator> {
  if (!SNAPSHOT_REF_PATTERN.test(ref) || tab.snapshotRefs?.has(ref) !== true)
    throw invalidRef(ref);
  const locator = tab.page.locator(`aria-ref=${ref}`);
  if ((await locator.count()) !== 1) throw invalidRef(ref);
  return locator;
}

function invalidRef(ref: string): BrowserRuntimeError {
  return new BrowserRuntimeError(
    'INVALID_LOCATOR',
    `Snapshot ref ${ref} is stale or unknown; take a new domSnapshot`,
  );
}

// 【補足】スナップショットテキスト中の `[ref=...]` をすべて抜き出し、形式が正しいものだけを集合にする。
// ReadonlySet は読み取り専用ビューの型（Java の Collections.unmodifiableSet に近いが、型レベルの制約のみ）。
function collectRefs(text: string): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const match of text.matchAll(/\[ref=([^\s\]]+)\]/g)) {
    const ref = match[1];
    if (ref !== undefined && SNAPSHOT_REF_PATTERN.test(ref)) refs.add(ref);
  }
  return refs;
}

// 【補足】テキストを maxChars 以内に収める。末尾に切り詰めを示すマーカー行を付けるので、
// その分（marker.length + 改行 1）を最初から使用済みとして数えておく。
function truncateLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `[truncated: snapshot exceeded ${maxChars} characters]`;
  const lines: string[] = [];
  let chars = marker.length + 1;
  let truncated = false;
  for (const line of text.split('\n')) {
    // Skip a line that does not fit instead of stopping: one long node must
    // not discard every ref that follows it.
    // 収まらない行は打ち切らずにスキップする。1 つの長いノードのせいで、
    // その後に続くすべての ref が捨てられてはならないため。
    if (chars + line.length + 1 > maxChars) {
      truncated = true;
      continue;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  if (truncated) lines.push(marker);
  return lines.join('\n');
}

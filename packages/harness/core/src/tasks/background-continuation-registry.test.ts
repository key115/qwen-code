/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { BackgroundContinuationRegistry } from './background-continuation-registry.js';

// 【補足】このファイルの役割: BackgroundContinuationRegistry のテスト。
// このレジストリは「バックグラウンドタスクの結果は出たが、まだ会話（エージェント）に取り込まれていない」
// 通知を記録しておく台帳。記録が残っている間は、元の業務セッション（sessionId + businessId の組）を
// 「まだ終わっていない」とみなし、早すぎる完了報告を防ぐ（hasUnfinishedBackgroundWork() が参照する）。
// register() は記録ごとに一意な ID を返し、consume()（取り込み済み）/ discard()（破棄）でその ID を消す。
// 【補足】このテストファイルは prettier の通常の整形と異なる改行スタイルで書かれているが、コードは変更しない方針。

describe(
  'background continuation records',
  () => {
    // 【補足】同じセッションを開き直して新旧 2 つのランタイム（Config インスタンス）が同時に存在する場合、
    // 古い方の破棄（clearOwner）で消えるのは古い所有者の記録だけで、新しい方の未消費の記録は残ること。
    // owner には「オブジェクトの同一性（参照の一致）」で所有者を見分けるための空オブジェクトを使っている。
    it(
      'clears only the retiring runtime when the same session is reopened',
      () => {
        const registry = new BackgroundContinuationRegistry();
        const oldOwner = {};
        const newOwner = {};
        registry.register(
          's',
          'old',
          oldOwner
        );
        registry.register(
          's',
          'new',
          newOwner
        );
        registry.clearOwner(oldOwner);
        expect(registry.isPending(
          's',
          'old'
        )).toBe(false);
        expect(registry.isPending(
          's',
          'new'
        )).toBe(true);
      }
    );
    // 【補足】同じセッション・業務 ID に複数の通知を登録した場合、それぞれ別の ID で独立に管理されること:
    //   1. 同じ組で 2 回 register すると別々の ID が返る。
    //   2. 1 つ目を consume しても（同じ ID を 2 回渡しても冪等）、2 つ目が残っているので pending のまま。
    //   3. 2 つ目を discard すると pending でなくなる。別セッション 'other' の記録は影響を受けない。
    //   4. clearSession('other') でそのセッションの記録をまとめて消せる（2 回呼んでも安全）。
    it(
      'keeps independent notifications pending until consumed or discarded',
      () => {
        const registry = new BackgroundContinuationRegistry();
        const first = registry.register(
          'session',
          'business'
        );
        const second = registry.register(
          'session',
          'business'
        );
        registry.register(
          'other',
          'business'
        );
        expect(first).not.toBe(second);
        registry.consume([first, first]);
        expect(registry.isPending(
          'session',
          'business'
        )).toBe(true);
        registry.discard([second, second]);
        expect(registry.isPending(
          'session',
          'business'
        )).toBe(false);
        expect(registry.isPending(
          'other',
          'business'
        )).toBe(true);
        registry.clearSession('other');
        registry.clearSession('other');
        expect(registry.isPending(
          'other',
          'business'
        )).toBe(false);
      }
    );
  }
);

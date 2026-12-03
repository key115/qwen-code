// 【補足】このファイルの役割: chat-capabilities.ts の対応表（MANAGED_CHAT_CAPABILITY_MAP）と変換関数
// （isManagedCapabilityOn / managedCapabilitiesFromSummary）の単体テスト。
// - Managed エージェントの Session 要約に含まれる capability フラグが、チャット UI の
//   どの表示領域（ChatRegion）を ON にするかを「文字どおり」固定（pin）し、意図しない変更を検知する。
// - 本番での呼び出し元: use-managed-chat-controller.ts が managedCapabilitiesFromSummary を使う。
// - daemon 側の同等テストは ../../daemon/chat-capabilities.test.ts。
import { describe, expect, it } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider.js';
import {
  MANAGED_CHAT_CAPABILITY_MAP,
  isManagedCapabilityOn,
  managedCapabilitiesFromSummary,
  type ManagedCapabilityKey,
} from './chat-capabilities.js';
import type { ChatRegion } from '../../chat-core/capabilities.js';

// Every non-empty decision, pinned literally: any assignment moving to []
// or to another region, and any empty key gaining a region, flips this red.
//
// 日本語
// 空でない対応付け（capability → 表示領域）をすべて文字どおりに固定する。どれかが [] に変わったり
// 別の領域へ移ったり、空だったキーが新たに領域を持ったりすると、このテストが失敗（赤）になる。
// 【補足】ここに列挙していないキー（canSend, actions など）は「領域なし（[]）」であることも暗に固定している。
const NON_EMPTY_DECISIONS = {
  canRename: ['sessionOps'],
  sessionClose: ['sessionOps'],
  sessionArchive: ['sessionOps'],
  sessionUnarchive: ['sessionOps'],
  sessionDelete: ['sessionOps'],
  childAgents: ['tasks'],
  tasks: ['tasks'],
  diagnostics: ['diagnostics'],
  artifacts: ['artifacts'],
  modelChange: ['modelSelection'],
  contextCompression: ['contextUsage'],
  approvalModeChange: ['approvalSelection'],
  terminal: ['terminal'],
};

// 【補足】対応表そのものの形（キー集合・各キーの領域）を検証するグループ。
describe('managed chat capability map', () => {
  // 【補足】対応表のキー集合が、ManagedAgentSessionSummary['capabilities'] 型のキー集合と完全一致するかを検証。
  // Required<T> は T の全プロパティを必須にする型なので、型にキーが追加されるとこのフィクスチャが
  // コンパイルエラーになり、テスト更新（＝対応表の見直し）を強制できる。型は実行時に消えるため、
  // 実行時にも Object.keys で比較して二重に守っている。
  it('covers exactly the managed capability keys (Required<> fixture)', () => {
    const fixture: Required<ManagedAgentSessionSummary['capabilities']> = {
      canSend: true,
      canCancel: true,
      canRename: true,
      sessionClose: true,
      sessionArchive: true,
      sessionUnarchive: true,
      sessionDelete: true,
      actions: true,
      childAgents: true,
      tasks: true,
      diagnostics: true,
      artifacts: true,
      workspaceTurns: true,
      modelChange: true,
      contextCompression: true,
      approvalModeChange: true,
      inputAttachments: true,
      btw: true,
      recap: true,
      terminal: true,
      clientFiles: true,
    };
    const keys: ManagedCapabilityKey[] = Object.keys(
      fixture,
    ) as ManagedCapabilityKey[];
    expect(Object.keys(MANAGED_CHAT_CAPABILITY_MAP).sort()).toEqual(
      keys.sort(),
    );
  });

  // 【補足】対応表から領域が空でないものだけを抜き出し、上の NON_EMPTY_DECISIONS と完全一致するかを検証。
  // Object.fromEntries / Object.entries は Java の Map#entrySet → Collectors.toMap に近い変換。
  it('pins every non-empty region assignment', () => {
    const nonEmpty = Object.fromEntries(
      Object.entries(MANAGED_CHAT_CAPABILITY_MAP).filter(
        ([, regions]) => regions.length > 0,
      ),
    );
    expect(nonEmpty).toEqual(NON_EMPTY_DECISIONS);
  });

  // 【補足】送信・キャンセル・アクション応答など「チャットの基本動作」に関わる capability は、
  // 任意表示の領域（sessionOps や terminal など）に紐づけないことを確認する。これらは領域の表示ではなく
  // コントローラー側の送信可否などで別途扱われるため【推測】。
  it('keeps core turn facts out of the optional regions', () => {
    expect(MANAGED_CHAT_CAPABILITY_MAP.canSend).toEqual([]);
    expect(MANAGED_CHAT_CAPABILITY_MAP.canCancel).toEqual([]);
    expect(MANAGED_CHAT_CAPABILITY_MAP.actions).toEqual([]);
    expect(MANAGED_CHAT_CAPABILITY_MAP.workspaceTurns).toEqual([]);
    expect(MANAGED_CHAT_CAPABILITY_MAP.clientFiles).toEqual([]);
  });
});

// 【補足】capability 値が 3 値（true / false / null・undefined＝不明）であることの扱いを検証するグループ。
describe('tri-state managed terminal capability', () => {
  // 【補足】明示的な true のときだけ ON。null/undefined（サーバーが不明と返した・未設定）は推測せず OFF にする。
  it('only an explicit true enables the region', () => {
    expect(isManagedCapabilityOn(true)).toBe(true);
    expect(isManagedCapabilityOn(false)).toBe(false);
    expect(isManagedCapabilityOn(null)).toBe(false);
    expect(isManagedCapabilityOn(undefined)).toBe(false);
  });

  // 【補足】managedCapabilitiesFromSummary の変換結果を検証する。
  // 1. 要約が無い（undefined）なら全領域 OFF。
  // 2. terminal: null（不明）なら terminal 領域は OFF。
  // 3. NON_EMPTY_DECISIONS の各キーを 1 つだけ true にしたとき、ON になる領域が期待どおりの集合と一致する。
  it('derives ChatCapabilities from ManagedAgentSessionSummary capabilities', () => {
    const empty = managedCapabilitiesFromSummary(undefined);
    expect(Object.values(empty).every((enabled) => enabled === false)).toBe(
      true,
    );
    expect(managedCapabilitiesFromSummary({ terminal: null }).terminal).toBe(
      false,
    );
    for (const [key, expected] of Object.entries(NON_EMPTY_DECISIONS)) {
      // 【補足】`[key]: true` は計算プロパティ名（computed property）。変数の値をキー名にしたオブジェクトを作る。
      const caps = managedCapabilitiesFromSummary({
        [key as ManagedCapabilityKey]: true,
      });
      const active = (Object.keys(caps) as ChatRegion[]).filter(
        (region) => caps[region],
      );
      expect(active).toEqual(expected);
    }
  });
});

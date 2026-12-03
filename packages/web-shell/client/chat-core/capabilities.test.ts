// 【補足】このファイルの役割: chat-core/capabilities.ts の regionsToCapabilities() の単体テスト。
// regionsToCapabilities は「表示してよい画面領域（region）名の一覧」から ChatCapabilities
// （各領域の表示可否フラグ）を作るヘルパーで、daemon 版・managed 版それぞれのコントローラーが
// 自分の対応機能を宣言するのに使う。ここでは「既定は全部非表示」「渡した領域だけ表示」を保証する。
import { describe, expect, it } from 'vitest';
import { regionsToCapabilities } from './capabilities.js';

describe('regionsToCapabilities', () => {
  // 【補足】空の一覧を渡すと全フラグが false（非表示）になることを確認する。
  // 既定が true だと、未対応の機能（例: managed 版に無い terminal）の UI が誤って表示されてしまうため。
  it('defaults every region to hidden', () => {
    const capabilities = regionsToCapabilities([]);
    expect(Object.values(capabilities).every((value) => value === false)).toBe(
      true,
    );
  });

  // 【補足】指定した領域（terminal, tasks）だけが true になり、指定していない領域は false のままであることを確認する。
  it('enables exactly the given regions', () => {
    const capabilities = regionsToCapabilities(['terminal', 'tasks']);
    expect(capabilities.terminal).toBe(true);
    expect(capabilities.tasks).toBe(true);
    expect(capabilities.modelSelection).toBe(false);
    expect(capabilities.usageStats).toBe(false);
  });
});

// 【補足】このファイルの役割: Config.activateFallbackMode()（config/config.ts）のテスト。
// フォールバックモードとは、メインモデルが使えない（クォータ超過など）ときに
// 軽量モデル（例: 'lite'）へ切り替える仕組み。内部では setModel(model, true) を await するだけ。
import { describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
describe('activateFallbackMode', () => {
  // 【補足】it.each は同じテストを引数違いで繰り返す vitest の機能（JUnit の @ParameterizedTest 相当）。
  // setModel が true（受け入れ）/ false（拒否）のどちらを返しても、
  // ちょうど 1 回 setModel('lite', true) が呼ばれることを検証する。
  // Config 全体を生成すると重いため、必要なメソッドだけ持つオブジェクトを `as unknown as Config` で
  // 型だけ Config に見せかけ、prototype のメソッドを .call() で this を差し替えて実行している。
  it.each([true, false])(
    'awaits the existing model selection when it returns %s',
    async (accepted) => {
      const setModel = vi.fn().mockResolvedValue(accepted);
      const config = {
        setModel,
        getContentGeneratorConfig: () => undefined,
      } as unknown as Config;
      await Config.prototype.activateFallbackMode.call(config, 'lite');
      expect(setModel).toHaveBeenCalledExactlyOnceWith('lite', true);
    },
  );
});

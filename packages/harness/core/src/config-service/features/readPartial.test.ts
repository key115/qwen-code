/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Read ツールの部分読み込み（partial read: 大きなファイルを自動で切り詰めて読む）を有効にするかを決める
// resolveReadPartialGate()（./readPartial.ts）のテスト。判定の優先順位は次のとおり:
// 1. 環境変数 OPEN_READ_PARTIAL が '1'/'0' ならそれに従う（source: 'env'）。それ以外の値は無効（'invalid_env'）。
// 2. 呼び出し側が対象外（eligible=false。メインエージェント以外など）なら無効（'ineligible'）。
// 3. QCS（リモート設定）の { enabled: boolean } に従う（'qcs'）。値が無ければ 'missing'、読み取り例外は 'unavailable' でいずれも無効。
// 利用元は tools/read-file.ts。不正値や不明な状態では無効側に倒す（fail closed）方針を検証する。
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】設定サービス（../index.js）の getConfigValue だけをモック化する。
const mocks = vi.hoisted(() => ({ getConfigValue: vi.fn() }));
vi.mock('../index.js', () => mocks);
import { resolveReadPartialGate } from './readPartial.js';

// 【補足】rule: 有効化する QCS 値の基本形。decide(): eligible（対象かどうか）を既定 true で判定する短縮ヘルパー。
// afterEach で環境変数の上書きとモックを毎回元に戻す。
const rule = { enabled: true };
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
const decide = (eligible = true) => resolveReadPartialGate(eligible);

describe('Read PARTIAL feature gate', () => {
  // 【補足】環境変数が無ければ、QCS の { enabled: true } だけで有効になる（source: 'qcs'）ことを確認する。
  it('enables with only a boolean QCS switch', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue(rule);
    expect(decide()).toEqual({ enabled: true, source: 'qcs' });
  });
  // 【補足】環境変数 '0'/'1' は QCS の値と逆でも優先され、対象外（eligible=false）でも適用される。
  // このとき QCS は一切参照されない（getConfigValue が呼ばれない）ことも確認する。
  it.each(['0', '1'])('lets explicit env %s override QCS, including unsupported surfaces', (env) => {
    vi.stubEnv('OPEN_READ_PARTIAL', env);
    mocks.getConfigValue.mockReturnValue({ ...rule, enabled: env === '0' });
    expect(decide(false)).toEqual({ enabled: env === '1', source: 'env' });
    expect(mocks.getConfigValue).not.toHaveBeenCalled();
  });
  // 【補足】環境変数が無く対象外（eligible=false）なら、QCS が有効でも無効になる（source: 'ineligible'）。
  it('rejects QCS on unsupported surfaces', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue(rule);
    expect(decide(false)).toMatchObject({ enabled: false, source: 'ineligible' });
  });
  // 【補足】値なし・null・素の true・配列・空オブジェクト・キー名の誤り（enable）・enabled が boolean でない値は、すべて無効になる。
  it.each([undefined, null, true, [], {}, { enable: true }, { enabled: 'true' }, { enabled: 1 }])('fails closed for invalid value %j', (value) => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue(value);
    expect(decide().enabled).toBe(false);
  });
  // 【補足】JSON 文字列の QCS 値も解釈でき、{ enabled: false } による明示的な停止も 'qcs' として扱われることを確認する。
  it('accepts JSON QCS values and explicit shutdown', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue(JSON.stringify({ enabled: true }));
    expect(decide()).toEqual({ enabled: true, source: 'qcs' });
    mocks.getConfigValue.mockReturnValue(JSON.stringify({ enabled: false }));
    expect(decide()).toEqual({ enabled: false, source: 'qcs' });
  });
  // 【補足】有効だった結果をキャッシュせず、QCS で停止・削除されたら次の判定から無効になることを確認する。
  it('does not retain an enabled snapshot after shutdown or deletion', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue(rule);
    expect(decide().enabled).toBe(true);
    mocks.getConfigValue.mockReturnValue({ enabled: false });
    expect(decide()).toEqual({ enabled: false, source: 'qcs' });
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(decide()).toMatchObject({ enabled: false, source: 'missing' });
  });
  // 【補足】旧実験の付随情報（cohort / revision / expires_at）は必須ではなく、あっても無視される（期限切れでも影響しない）ことを確認する。
  it('ignores legacy experiment metadata instead of requiring it', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockReturnValue({ ...rule, cohort: 'enabled', revision: 'old', expires_at: '2020-01-01T00:00:00Z' });
    expect(decide()).toEqual({ enabled: true, source: 'qcs' });
  });
  // 【補足】環境変数が '1'/'0' 以外（'true' など）の場合、QCS の有効値で黙って代用せず無効（'invalid_env'）にすることを確認する。
  it('fails closed for invalid explicit env values rather than silently using an enabling rule', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', 'true');
    mocks.getConfigValue.mockReturnValue(rule);
    expect(decide()).toEqual({ enabled: false, source: 'invalid_env' });
  });
  // 【補足】getConfigValue() が例外を投げても呼び出し元へ伝播させず、無効（'unavailable'）として扱うことを確認する。
  it('does not throw when the QCS cache is unavailable', () => {
    vi.stubEnv('OPEN_READ_PARTIAL', undefined);
    mocks.getConfigValue.mockImplementation(() => { throw new Error('private'); });
    expect(decide()).toMatchObject({ enabled: false, source: 'unavailable' });
  });
});

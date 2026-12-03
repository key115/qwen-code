/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: codebase_backflow 機能ゲート（./codebaseBackflow.ts）のテスト。
// このゲートは「機能の有効/無効（enabled）」と「利用を許可する組織 ID のリスト（allowed_org_ids）」を持ち、
// 環境変数 CODEBASE_BACKFLOW_FEATURE_ENV で有効/無効だけを上書きできる（組織リストは上書きできない）。
// 主な検証観点: 値の正規化（前後空白除去・重複除去）、旧形式（boolean のみ）の拒否、不正な更新時の直前値保持、
// 環境変数上書きの範囲、購読者への通知と「現在状態の再送（replay）」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnabledGateValue } from './gateParseUtils.js';

// 【補足】モック名は getFeatureGateValue だが、../index.js の getConfigValue として差し込んでいる。
const mocks = vi.hoisted(() => ({
  getFeatureGateValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getFeatureGateValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));

vi.mock('../../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

describe('config-service/features/codebaseBackflow', () => {
  let feature: typeof import('./codebaseBackflow.js');
  let valueListener: ((value: unknown) => void) | undefined;

  // 【補足】購読関数のモック実装で、feature が登録したコールバックを valueListener に保存する。
  // これをテストから直接呼ぶことで「設定サービスから変更通知が来た」状況を再現できる。
  // 動的 import でモジュールを読み直し、内部に保持される直前の有効値などをテストごとに初期化する。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.getFeatureGateValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    valueListener = undefined;
    mocks.subscribeConfigValue.mockImplementation(
      (_key: string, listener: (value: unknown) => void) => {
        valueListener = listener;
        return () => {};
      },
    );
    vi.unstubAllEnvs();
    feature = await import('./codebaseBackflow.js');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】共通パーサー parseEnabledGateValue() が null を「有効/無効の指定なし」（undefined）として扱うことの確認。
  it('treats null as an invalid enabled override', () => {
    expect(parseEnabledGateValue(null)).toBeUndefined();
  });

  // 【補足】登録時に 'codebase_backflow' を購読し、値が無い間は無効（default-off）であることを確認する。
  it('registers a default-off QCS gate', () => {
    feature.registerCodebaseBackflowFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      'codebase_backflow',
      expect.any(Function),
    );
    expect(feature.isCodebaseBackflowEnabled()).toBe(false);
  });

  // 【補足】組織 ID は前後空白を除去し重複を取り除いて正規化されること、リストに無い組織は許可されないことを確認する。
  it('reads and normalizes the QCS object configuration', () => {
    mocks.getFeatureGateValue.mockReturnValue({
      enabled: true,
      allowed_org_ids: [' org-1 ', 'org-1', 'org-2'],
    });

    expect(feature.getCodebaseBackflowConfig()).toEqual({
      enabled: true,
      allowedOrgIds: ['org-1', 'org-2'],
    });
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('external-org')).toBe(
      false,
    );
  });

  // 【補足】旧形式の素の true や、allowed_org_ids が無い不完全な値は受け付けず、無効になることを確認する。
  // mockReturnValueOnce は「次の 1 回だけ」その値を返すモック設定。
  it('rejects legacy boolean and incomplete QCS values', () => {
    mocks.getFeatureGateValue.mockReturnValueOnce(true);
    expect(feature.isCodebaseBackflowEnabled()).toBe(false);

    mocks.getFeatureGateValue.mockReturnValueOnce({ enabled: true });
    expect(feature.isCodebaseBackflowEnabled()).toBe(false);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(false);
  });

  // 【補足】onChange で届いた JSON 文字列の更新が内部に保持され、その後 getConfigValue() が undefined を返しても
  // 保持した値で判定されることを確認する。registration オブジェクトは製品層の登録 API の形を真似ているだけ。
  it('applies JSON QCS updates received through onChange', () => {
    feature.registerCodebaseBackflowFeature();
    const registration = { onChange: valueListener! };

    registration.onChange(
      '{"enabled":true,"allowed_org_ids":["org-1"]}',
    );
    mocks.getFeatureGateValue.mockReturnValue(undefined);

    expect(feature.isCodebaseBackflowEnabled()).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);
  });

  // 【補足】環境変数 '0' はリモートの有効を打ち消し、'1' はリモートの無効を打ち消す。
  // ただし組織の許可判定は常にリモートの allowed_org_ids に従い、環境変数では外部組織を許可できないことを確認する。
  it('lets the environment override enabled without bypassing the org list', () => {
    mocks.getFeatureGateValue.mockReturnValue({
      enabled: true,
      allowed_org_ids: ['org-1'],
    });
    vi.stubEnv(feature.CODEBASE_BACKFLOW_FEATURE_ENV, '0');
    expect(feature.isCodebaseBackflowEnabled()).toBe(false);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);

    mocks.getFeatureGateValue.mockReturnValue({
      enabled: false,
      allowed_org_ids: ['org-1'],
    });
    vi.stubEnv(feature.CODEBASE_BACKFLOW_FEATURE_ENV, '1');
    expect(feature.isCodebaseBackflowEnabled()).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('external-org')).toBe(
      false,
    );
  });

  // 【補足】環境変数で有効化してもリモート設定が無ければ、組織は 1 つも許可されない（安全側に倒す: fail closed）ことを確認する。
  it('fails closed for organizations when env enables without QCS config', () => {
    mocks.getFeatureGateValue.mockReturnValue(undefined);
    vi.stubEnv(feature.CODEBASE_BACKFLOW_FEATURE_ENV, '1');

    expect(feature.isCodebaseBackflowEnabled()).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(false);
  });

  // 【補足】リモートで無効の設定が届いても、環境変数で強制的に有効化されていれば購読者には true が通知されることを確認する。
  it('notifies enabled when env forces on a QCS-disabled config', () => {
    feature.registerCodebaseBackflowFeature();
    const registration = { onChange: valueListener! };
    const listener = vi.fn();
    feature.subscribeCodebaseBackflowEnabled(listener);
    vi.stubEnv(feature.CODEBASE_BACKFLOW_FEATURE_ENV, '1');

    registration.onChange({
      enabled: false,
      allowed_org_ids: ['org-1'],
    });

    expect(listener).toHaveBeenCalledWith(true);
    expect(feature.isCodebaseBackflowEnabled()).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);
  });

  // 【補足】有効な値の後に解釈できない値（'not-json'）が来たら警告を出し、直前の有効値（last known-good）を保持し続けることを確認する。
  it('keeps the last valid QCS value when an update is invalid', () => {
    feature.registerCodebaseBackflowFeature();
    const registration = { onChange: valueListener! };

    registration.onChange({
      enabled: true,
      allowed_org_ids: ['org-1'],
    });
    registration.onChange('not-json');
    mocks.getFeatureGateValue.mockReturnValue(undefined);

    expect(feature.isCodebaseBackflowEnabled()).toBe(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(true);
    expect(mocks.runLogger.warn).toHaveBeenCalled();
  });

  // 【補足】1. 設定変更で購読者に true が通知される。
  // 2. 後から購読した listener にも現在の状態（true）が非同期に再送される（vi.waitFor で非同期の呼び出しを待つ）。
  // 3. 解除した listener には以降の通知が届かず、組織リストは新しい値（org-2 のみ）に置き換わることを確認する。
  it('notifies subscribers for config changes and replays enabled state', async () => {
    feature.registerCodebaseBackflowFeature();
    const registration = { onChange: valueListener! };
    const firstListener = vi.fn();
    const unsubscribe = feature.subscribeCodebaseBackflowEnabled(firstListener);

    registration.onChange({
      enabled: true,
      allowed_org_ids: ['org-1'],
    });

    expect(firstListener).toHaveBeenCalledWith(true);

    const replayedListener = vi.fn();
    feature.subscribeCodebaseBackflowEnabled(replayedListener);
    await vi.waitFor(() => expect(replayedListener).toHaveBeenCalledWith(true));

    unsubscribe();
    registration.onChange({
      enabled: true,
      allowed_org_ids: ['org-2'],
    });
    expect(firstListener).toHaveBeenCalledTimes(1);
    expect(replayedListener).toHaveBeenLastCalledWith(true);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-1')).toBe(false);
    expect(feature.isCodebaseBackflowOrganizationAllowed('org-2')).toBe(true);
  });
});

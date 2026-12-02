/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workflow-ancestor-trust.ts の createParentWorkflowAncestorTrustProvider() の単体テスト。
// 作業ディレクトリの祖先ディレクトリにあるワークフロー定義を信頼してよいかを、親プロセス（ACP ホスト）へ
// 拡張メソッド（WORKFLOW_ANCESTOR_TRUST_METHOD）で問い合わせるプロバイダーを検証する。
// 本体は acpAgent.ts が管理された親（managed parent）配下のセッションで作り、Config に渡す。
// 設計は fail-closed（少しでも怪しければ全ディレクトリ false）。各テストは「どの状況で問い合わせずに拒否するか」
// 「遅れて届いた応答をどう捨てるか」を確認している。
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { WORKFLOW_ANCESTOR_TRUST_METHOD } from '@qwen-code/acp-bridge/workflowAncestorTrust';
import {
  createParentWorkflowAncestorTrustProvider,
  WORKFLOW_ANCESTOR_TRUST_TIMEOUT_MS,
} from './workflow-ancestor-trust.js';

describe('private parent workflow ancestor trust', () => {
  const target = path.resolve('repo', 'packages', 'app');
  const ancestors = [path.dirname(target), path.dirname(path.dirname(target))];

  afterEach(() => vi.useRealTimers());

  // 【補足】テスト用の状態一式を作る。trusted / sessionId / targetDir / epoch をクロージャで保持し、
  // authenticate()・bind()・close()・setCwd() でテスト中に状態を変えられるようにする。
  // extMethod（親への問い合わせ）は既定で「1 つ目の祖先だけ信頼」という応答を返すモック。
  // epoch は cwd 変更の世代番号で、奇数＝変更中、偶数＝安定（acpAgent.ts の cwd 変更処理の規約）。
  function setup() {
    let trusted = false;
    let sessionId: string | undefined;
    let targetDir = target;
    let epoch = 0;
    const extMethod = vi
      .fn()
      .mockResolvedValue({ v: 1, trusted: [true, false] });
    return {
      extMethod,
      provider: createParentWorkflowAncestorTrustProvider(
        { extMethod },
        {
          isParentTrusted: () => trusted,
          getSessionId: () => sessionId,
          getCwdState: () => ({ canonicalTargetDir: targetDir, epoch }),
        },
      ),
      authenticate() {
        trusted = true;
      },
      bind(id = 'live-session') {
        sessionId = id;
      },
      close() {
        trusted = false;
      },
      setCwd(directory: string, revision: number) {
        targetDir = directory;
        epoch = revision;
      },
    };
  }

  // 【補足】親が認証済みでない、またはセッションに紐付いていない間は、親に問い合わせることなく全拒否する。
  // 両方そろって初めて extMethod が呼ばれ、要求ペイロード（v / sessionId / canonicalTargetDir / ancestorDirs）が送られる。
  it('denies before authentication or session binding without querying', async () => {
    const state = setup();
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
    state.authenticate();
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
    expect(state.extMethod).not.toHaveBeenCalled();
    state.bind();
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      true,
      false,
    ]);
    expect(state.extMethod).toHaveBeenCalledWith(
      WORKFLOW_ANCESTOR_TRUST_METHOD,
      {
        v: 1,
        sessionId: 'live-session',
        canonicalTargetDir: target,
        ancestorDirs: ancestors,
      },
    );
  });

  // 【補足】cwd が変わった後の問い合わせでは、その時点の正規化済みターゲットディレクトリを送ること（結果を使い回さない）。
  it('queries each lookup with its current canonical target', async () => {
    const state = setup();
    state.authenticate();
    state.bind();
    await state.provider(ancestors, target);
    const next = path.join(target, 'nested');
    state.setCwd(next, 2);
    state.extMethod.mockResolvedValue({ v: 1, trusted: [false] });
    await expect(state.provider([target], next)).resolves.toEqual([false]);
    expect(state.extMethod).toHaveBeenLastCalledWith(
      WORKFLOW_ANCESTOR_TRUST_METHOD,
      {
        v: 1,
        sessionId: 'live-session',
        canonicalTargetDir: next,
        ancestorDirs: [target],
      },
    );
  });

  // 【補足】不正な応答（空・未知のバージョン v:2・件数不一致・boolean 以外・疎配列 new Array(2)）は、
  // 一部だけ採用せず応答全体を拒否する。%j は値を JSON で表示する it.each の書式指定子。
  it.each([
    {},
    { v: 2, trusted: [true, true] },
    { v: 1, trusted: [true] },
    { v: 1, trusted: [true, 'true'] },
    { v: 1, trusted: new Array(2) },
  ])('denies the entire malformed response %j', async (response) => {
    const state = setup();
    state.authenticate();
    state.bind();
    state.extMethod.mockResolvedValue(response);
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
  });

  // 【補足】親がこのメソッドに未対応（method not found）または切断されていて例外になった場合も全拒否。
  it('denies an unsupported or disconnected parent', async () => {
    const state = setup();
    state.authenticate();
    state.bind();
    state.extMethod.mockRejectedValue(new Error('method not found'));
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
  });

  // 【補足】問い合わせ中に親との接続が閉じた（close）、または別セッションに紐付け直された（rebind）場合、
  // 後から届いた「全部信頼」の応答は古い状況に対するものなので破棄して全拒否する（TOCTOU 対策）。
  it.each(['close', 'rebind'] as const)(
    'discards a late grant after %s',
    async (change) => {
      const state = setup();
      state.authenticate();
      state.bind();
      let resolve: (value: Record<string, unknown>) => void = () => undefined;
      state.extMethod.mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const pending = state.provider(ancestors, target);
      if (change === 'close') state.close();
      else state.bind('another-session');
      resolve({ v: 1, trusted: [true, true] });
      await expect(pending).resolves.toEqual([false, false]);
    },
  );

  // 【補足】応答しない親はタイムアウト（WORKFLOW_ANCESTOR_TRUST_TIMEOUT_MS）で打ち切って全拒否する。
  // その後に遅れて reject されても未処理の Promise 拒否（unhandled rejection）にならず、
  // タイマーも残っていない（getTimerCount() === 0）ことを確認する。
  it('bounds a stuck parent and consumes a late rejection', async () => {
    vi.useFakeTimers();
    const state = setup();
    state.authenticate();
    state.bind();
    let reject: (error: Error) => void = () => undefined;
    state.extMethod.mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    const pending = state.provider(ancestors, target);
    await vi.advanceTimersByTimeAsync(WORKFLOW_ANCESTOR_TRUST_TIMEOUT_MS);
    await expect(pending).resolves.toEqual([false, false]);
    reject(new Error('late disconnect'));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】epoch が奇数（cwd 変更の途中）の間は問い合わせずに拒否し、偶数（変更完了）になれば問い合わせる。
  it('denies during a cwd transition without querying the parent', async () => {
    const state = setup();
    state.authenticate();
    state.bind();
    state.setCwd(target, 1);
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
    expect(state.extMethod).not.toHaveBeenCalled();
    state.setCwd(target, 2);
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      true,
      false,
    ]);
  });

  // 【補足】問い合わせ対象のターゲットが現在の cwd と異なる（古い cwd で取得された判定要求）なら問い合わせずに拒否。
  it('denies a lookup captured before the current cwd without querying', async () => {
    const state = setup();
    state.authenticate();
    state.bind();
    state.setCwd(path.join(target, 'nested'), 2);
    await expect(state.provider(ancestors, target)).resolves.toEqual([
      false,
      false,
    ]);
    expect(state.extMethod).not.toHaveBeenCalled();
  });

  // 【補足】問い合わせ中に cwd 状態が変わった場合、遅れて届いた応答を捨てることを 4 パターンで検証する:
  // - target: ターゲットだけ変わった（epoch は同じ 0）
  // - transition: 変更中（epoch 1）になった
  // - settled: 同じディレクトリだが epoch が 2 に進んだ（変更が 1 回完了した）
  // - roundtrip: 別ディレクトリへ移って元に戻った（ディレクトリは同じだが epoch 4）
  // ディレクトリ名の一致だけでは「同じ状況」と言えないため、epoch でも照合している。
  it.each(['target', 'transition', 'settled', 'roundtrip'])(
    'rejects a late reply after cwd %s changes',
    async (change) => {
      const state = setup();
      state.authenticate();
      state.bind();
      let release!: (value: Record<string, unknown>) => void;
      state.extMethod.mockReturnValue(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = state.provider(ancestors, target);
      state.setCwd(
        change === 'target' || change === 'transition'
          ? path.join(target, 'nested')
          : target,
        change === 'target'
          ? 0
          : change === 'transition'
            ? 1
            : change === 'settled'
              ? 2
              : 4,
      );
      release({ v: 1, trusted: [true, true] });
      await expect(pending).resolves.toEqual([false, false]);
    },
  );

  // 【補足】祖先が 0 件なら問い合わせず空配列、上限（acp-bridge の WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS = 256 件）を超える
  // 257 件なら問い合わせずに全拒否する（巨大な要求を親へ送らない）。
  it('does not send empty or oversized batches', async () => {
    const state = setup();
    state.authenticate();
    state.bind();
    await expect(state.provider([], target)).resolves.toEqual([]);
    const oversized = Array.from({ length: 257 }, () => ancestors[0]);
    await expect(state.provider(oversized, target)).resolves.toEqual(
      oversized.map(() => false),
    );
    expect(state.extMethod).not.toHaveBeenCalled();
  });
});

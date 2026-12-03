/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  parseHostedApprovalSelection,
  readHostedTurnApprovalSelection,
  hostedTurnApproval,
  createHostedLiveApprovalReader,
} from './hosted-approval-selection.js';

// 【補足】このファイルの役割: ./hosted-approval-selection.ts の単体テスト。Hosted ハーネスでは Turn（プロンプト
// 1 回分の実行）ごとに「承認選択（approval selection）」= 承認モード（default / auto-edit / yolo / auto）、
// 改訂番号（revision）、plan モード、権限ルールをピン留めし、承認待ちの間は制御面（control plane）での
// モード変更をポーリングで追跡する。ここでは
//   - 外部 JSON の厳密な検証（parseHostedApprovalSelection）
//   - ジャーナルからの Turn 単位の選択の読み出し（readHostedTurnApprovalSelection / hostedTurnApproval）
//   - 待機中のライブ読み取り（createHostedLiveApprovalReader）の「後退（regression）拒否」と直列化
// を確認する。承認モードは「ツールを無確認で実行してよいか」に直結するので、不正値や古い値で
// 権限が緩くならないこと（フェイルクローズ）が重要。
//
// 【補足】テスト用の偽 ManagedSession を作るヘルパー。ジャーナルには input.accepted イベントが 1 件だけあり、
// その admissionRef を読むと { promptId, approvalSelection? } の JSON が返る。
//   - selection: 受理時に保存された承認選択（省略すると「選択なし」）。
//   - promptId: 保存された JSON 側の promptId（イベント側の inputId は常に 'prompt'）。食い違いの検証に使う。
//   - source: 入力の発生源。'hosted-harness' 以外は wake（監視・自動化などによる起動）扱いになる。
// `as unknown as ManagedSession` は必要なメンバーだけを持つ偽物を本物の型として扱うための二段キャスト。
function committed(
  selection?: unknown,
  promptId = 'prompt',
  source = 'hosted-harness',
) {
  const bytes = Buffer.from(
    JSON.stringify({
      promptId,
      ...(selection === undefined ? {} : { approvalSelection: selection }),
    }),
  );
  return {
    authority: {
      committedSequence: 1,
      eventsInSequenceRange: () => [
        {
          kind: 'input.accepted',
          payload: {
            inputId: 'prompt',
            source,
            admissionRef: {
              resourceId: 'admission',
              kind: 'managed-admission',
              schemaVersion: 1,
              byteLength: bytes.length,
              digest: '0'.repeat(64),
            },
          },
        },
      ],
    },
    resources: { read: async () => bytes },
  } as unknown as ManagedSession;
}

describe('Hosted approval selection', () => {
  // 【補足】選択なし（承認選択を送らない古い呼び出し元）は undefined で許可。
  // revision 0（= セッション定義の初期値そのもの）では default / auto-edit / yolo のみ許可される。
  it('permits legacy callers and exact supported modes at revision zero', () => {
    expect(parseHostedApprovalSelection(undefined)).toBeUndefined();
    for (const mode of ['default', 'auto-edit', 'yolo'])
      expect(parseHostedApprovalSelection({ mode, revision: 0 })).toEqual({
        mode,
        revision: 0,
      });
  });
  // 【補足】不正な選択はすべて同じエラーで拒否する（フェイルクローズ）。主なケース:
  // null・配列・空オブジェクト、mode が配列/余分な空白/大文字/未知の値、revision 0 の 'auto' や権限ルール付き
  // （これらは制御面が設定すると必ず revision 1 以上になる）、負数・小数・安全な整数範囲外・文字列の revision、
  // 未知のキー（extra）。
  it.each([
    null,
    [],
    {},
    { mode: ['yolo'], revision: 1 },
    { mode: 'yolo ', revision: 1 },
    { mode: 'AUTO', revision: 1 },
    { mode: 'auto', revision: 0 },
    {
      mode: 'default',
      revision: 0,
      permissionRules: { allow: ['Read'], ask: [], deny: [] },
    },
    { mode: 'yolo', revision: -1 },
    { mode: 'yolo', revision: 1.5 },
    { mode: 'yolo', revision: Number.MAX_SAFE_INTEGER + 1 },
    { mode: 'yolo', revision: '1' },
    { mode: 'yolo', revision: 1, extra: true },
  ])('rejects an invalid snapshot %j', (value) => {
    expect(() => parseHostedApprovalSelection(value)).toThrow(
      'Invalid Hosted approval selection',
    );
  });
  // 【補足】受理時にコミットされた選択（yolo）が Turn の実効モードになり、タイムアウトは定義の初期値を維持する。
  // 選択が無ければ初期設定がそのまま使われる。
  it('uses the committed Turn override and retains the initial timeout', async () => {
    const initial = { mode: 'default' as const, timeoutMs: 12345 };
    expect(
      await hostedTurnApproval(
        committed({ mode: 'yolo', revision: 2 }),
        'prompt',
        initial,
      ),
    ).toEqual({ mode: 'yolo', timeoutMs: 12345 });
    expect(await hostedTurnApproval(committed(), 'prompt', initial)).toEqual(
      initial,
    );
  });
  // 【補足】plan モード（実行せず計画だけ立てるモード）は承認モードとは独立のフラグで、どのモードとも組み合わせられる。
  // 実効設定（hostedTurnApproval の戻り値）には planMode は含まれない。planMode は true 以外の値を許さず、
  // plan モードの選択は revision 1 以上でなければならない（初期値 revision 0 では plan モードを表せない）。
  it('keeps Plan independent of the execution policy and requires a positive snapshot revision', async () => {
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo']) {
      expect(
        parseHostedApprovalSelection({ mode, revision: 1, planMode: true }),
      ).toEqual({ mode, revision: 1, planMode: true });
      expect(
        await hostedTurnApproval(
          committed({ mode, revision: 1, planMode: true }),
          'prompt',
          { mode: 'default', timeoutMs: 1000 },
        ),
      ).toEqual({ mode, timeoutMs: 1000 });
    }
    for (const planMode of [false, null, 'true', 1])
      expect(() =>
        parseHostedApprovalSelection({ mode: 'yolo', revision: 1, planMode }),
      ).toThrow();
    expect(() =>
      parseHostedApprovalSelection({
        mode: 'yolo',
        revision: 0,
        planMode: true,
      }),
    ).toThrow();
  });
  // 【補足】権限ルール（allow/ask/deny）は Turn 開始時にスナップショットされる。待機中に新しい revision で
  // 異なるルールが来ても途中で差し替えず、'regressed' エラーで拒否する（実行中に方針が変わるのを防ぐ）。
  // 最後の expect は、元のルールオブジェクトが書き換えられていないこと（防御的コピー）の確認。
  it('snapshots rules and refuses a same-revision rewrite or an active policy replacement', async () => {
    const permissionRules = {
      allow: ['Bash(git status*)'],
      ask: ['Write'],
      deny: [],
    };
    const selected = { mode: 'auto' as const, revision: 2, permissionRules };
    expect(
      await hostedTurnApproval(committed(selected), 'prompt', {
        mode: 'default',
        timeoutMs: 1000,
      }),
    ).toEqual({ mode: 'auto', timeoutMs: 1000, permissionRules });
    let current = selected;
    const read = createHostedLiveApprovalReader(
      { mode: 'auto', timeoutMs: 1000, permissionRules },
      selected,
      async () => current,
    );
    await expect(read()).resolves.toMatchObject({ permissionRules });
    current = {
      ...selected,
      revision: 3,
      permissionRules: { allow: [], ask: [], deny: [] },
    };
    await expect(read()).rejects.toThrow('regressed');
    expect(permissionRules.allow).toEqual(['Bash(git status*)']);
  });
  // 【補足】wake（監視・自動化・セッションメッセージによる起動）由来の Turn は受理時の選択を持たないので、
  // 渡された読み取り関数（本番では SQL ストアの現在値）から選択を取得してピン留めする。
  // 一方、通常の hosted-harness 入力で選択がコミット済みなら、その値を使い読み取り関数は呼ばない。
  it.each(['monitor', 'automation', 'session_message'])(
    'seeds a %s wake from SQL while preserving a normal Turn admission',
    async (source) => {
      const permissionRules = {
        allow: ['Read'],
        ask: ['Bash'],
        deny: ['Write'],
      };
      const current = vi.fn(async () => ({
        mode: 'auto' as const,
        revision: 4,
        permissionRules,
      }));
      const wake = committed(undefined, 'prompt', source);
      const selected = await readHostedTurnApprovalSelection(
        wake,
        'prompt',
        current,
      );
      expect(selected).toEqual({ mode: 'auto', revision: 4, permissionRules });
      await expect(
        hostedTurnApproval(
          wake,
          'prompt',
          { mode: 'default', timeoutMs: 1000 },
          selected,
        ),
      ).resolves.toEqual({ mode: 'auto', timeoutMs: 1000, permissionRules });
      current.mockClear();
      const admitted = committed({ mode: 'default', revision: 2 });
      expect(
        await readHostedTurnApprovalSelection(admitted, 'prompt', current),
      ).toEqual({ mode: 'default', revision: 2 });
      expect(current).not.toHaveBeenCalled();
    },
  );
  // 【補足】(1) 保存された選択が別のプロンプトのもの（promptId 不一致）なら拒否。
  // (2) revision 0 なのに定義の初期値（default）と異なるモード（yolo）なら、定義との矛盾として拒否。
  it('refuses mismatched prompts and conflicting revision-zero snapshots', async () => {
    const initial = { mode: 'default' as const, timeoutMs: 1000 };
    await expect(
      hostedTurnApproval(
        committed({ mode: 'yolo', revision: 1 }, 'other'),
        'prompt',
        initial,
      ),
    ).rejects.toThrow();
    await expect(
      hostedTurnApproval(
        committed({ mode: 'yolo', revision: 0 }),
        'prompt',
        initial,
      ),
    ).rejects.toThrow();
  });
  // 【補足】ライブ読み取りは、モードを緩める方向（auto-edit → yolo）にも厳しくする方向（→ default）にも追従する。
  // ただしピン留めされた admission オブジェクトやタイムアウトは変更しない。
  // 一度 revision 5 を見た後に revision 4 が返る（後退）と 'regressed' で拒否する。
  it('reads the current policy in both directions without changing the Turn snapshot or timeout', async () => {
    const admission = {
      mode: 'auto-edit' as const,
      revision: 3,
      planMode: true as const,
    };
    let selected = {
      mode: 'yolo' as 'default' | 'auto-edit' | 'yolo',
      revision: 4,
    };
    const read = createHostedLiveApprovalReader(
      { mode: 'auto-edit', timeoutMs: 12345 },
      admission,
      async () => selected,
    );
    await expect(read()).resolves.toEqual({ mode: 'yolo', timeoutMs: 12345 });
    selected = { mode: 'default', revision: 5 };
    await expect(read()).resolves.toEqual({
      mode: 'default',
      timeoutMs: 12345,
    });
    expect(admission).toEqual({
      mode: 'auto-edit',
      revision: 3,
      planMode: true,
    });
    selected = { mode: 'yolo', revision: 4 };
    await expect(read()).rejects.toThrow('regressed');
  });
  // 【補足】ライブ読み取りで選択が無い（undefined）、または基準（revision 2）より古い revision が返ったら、
  // 初期設定にフォールバックせずエラーにする（古い情報で承認を緩めないため）。
  it.each([
    undefined,
    { mode: 'default' as const, revision: 1 },
    { mode: 'yolo' as const, revision: 2 },
  ])(
    'refuses missing or regressed live policy %j without a fallback',
    async (selection) => {
      const read = createHostedLiveApprovalReader(
        { mode: 'default', timeoutMs: 1000 },
        { mode: 'default', revision: 2 },
        async () => selection,
      );
      await expect(read()).rejects.toThrow('missing or regressed');
    },
  );
  // 【補足】ストアへの問い合わせ自体が失敗した場合も、フォールバックせずそのエラーを伝える。
  it('does not fall back after a policy transport failure', async () => {
    const read = createHostedLiveApprovalReader(
      { mode: 'yolo', timeoutMs: 1000 },
      undefined,
      async () => {
        throw new Error('writer fenced');
      },
    );
    await expect(read()).rejects.toThrow('writer fenced');
  });
  // 【補足】read() が同時に 2 回呼ばれても、問い合わせは 1 つずつ順番に行われることの確認。
  // 1 回目の問い合わせを手動で解決できる Promise（release）で止めておき、その間 2 回目が始まらないこと、
  // 解決後に 2 回目が実行され、それぞれ正しい結果になることを検証する。
  // 直列化しないと revision の比較順序が乱れ、誤って「後退」と判定したり見逃したりする。
  // `let release!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  it('serializes concurrent policy queries before comparing their revisions', async () => {
    let release!: (selection: { mode: 'default'; revision: number }) => void;
    const firstQuery = new Promise<{ mode: 'default'; revision: number }>(
      (resolve) => {
        release = resolve;
      },
    );
    const query = vi
      .fn()
      .mockReturnValueOnce(firstQuery)
      .mockResolvedValueOnce({ mode: 'yolo', revision: 1 });
    const read = createHostedLiveApprovalReader(
      { mode: 'default', timeoutMs: 1000 },
      undefined,
      query,
    );
    const first = read();
    const second = read();
    await Promise.resolve();
    expect(query).toHaveBeenCalledOnce();
    release({ mode: 'default', revision: 0 });
    await expect(first).resolves.toEqual({ mode: 'default', timeoutMs: 1000 });
    await expect(second).resolves.toEqual({ mode: 'yolo', timeoutMs: 1000 });
    expect(query).toHaveBeenCalledTimes(2);
  });
  // 【補足】直列化のための Promise チェーンが 1 回の失敗で壊れず、次の read() が正常に動くことの確認。
  it('keeps the serialized reader usable after a failed query', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(new Error('transport down'))
      .mockResolvedValueOnce({ mode: 'yolo', revision: 1 });
    const read = createHostedLiveApprovalReader(
      { mode: 'default', timeoutMs: 1000 },
      undefined,
      query,
    );
    const first = read();
    const second = read();
    await expect(first).rejects.toThrow('transport down');
    await expect(second).resolves.toEqual({ mode: 'yolo', timeoutMs: 1000 });
  });
});

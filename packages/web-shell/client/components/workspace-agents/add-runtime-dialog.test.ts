/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  connectExistingWith,
  findReplacementRuntime,
  joinCommands,
  joinCoordinatorCommand,
  joinCoordinatorWith,
  joinOutcome,
  parseJoinLink,
} from './add-runtime-dialog';
import { runtimePrograms } from './agents-view-logic';

// 【補足】このファイルの役割: 「ランタイムを追加」ダイアログ（./add-runtime-dialog.tsx）が export している
// 純粋関数群の単体テスト（React の描画は伴わない。描画側は add-runtime-dialog-save.test.tsx）。
// - joinCommands / joinCoordinatorCommand: 相手マシンで実行するシェルコマンド文字列の生成（引用符処理・トークン秘匿）。
// - findReplacementRuntime: 既存ランタイムの置き換え時に、新しく現れた置き換え先を見つける。
// - parseJoinLink: 参加リンク（https://host/.../join/<workspaceId>）の解析。CLI の `qwen serve --join` と同じ規則。
// - joinOutcome / connectExistingWith / joinCoordinatorWith: デーモン API の応答を RuntimeJoinOutcome に変換する
//   ラッパー（agents-route.tsx から使われる）。
// - runtimePrograms（./agents-view-logic.ts）: ランタイムが実行できるプログラム一覧の正規化。

describe('joinCommands', () => {
  const join = {
    token: 'secret-token',
    workspaceId: 'workspace-id',
    expiresAt: Date.now() + 60_000,
  };

  // 【補足】シェルインジェクション対策の検証: アドレスに `'$(id)'` のような悪意ある文字列が含まれても、
  // シングルクォートを `'"'"'` の形でエスケープして安全に引用すること。
  // また、トークンはコマンドライン引数（argv、ps コマンド等で他ユーザーから見える）ではなく環境変数で渡し、
  // コマンド文字列中に 1 回だけ現れること。
  it('quotes the coordinator address and keeps the token out of qwen argv', () => {
    const command = joinCommands("https://host/base'$(id)'", join).qwen;

    expect(command).toContain(
      "QWEN_AGENT_HOST_ENROLLMENT_TOKEN='secret-token'",
    );
    expect(command).toContain("'\"'\"'");
    expect(command).toContain('--join ');
    expect(command.match(/secret-token/g)).toHaveLength(1);
  });

  // 【補足】クエリ文字列付きのアドレスは不正として例外を投げること（参加リンクの組み立てが壊れるため）。
  it('rejects coordinator addresses with URL parameters', () => {
    expect(() => joinCommands('https://host/base?next=other', join)).toThrow(
      'Invalid coordinator address.',
    );
  });
});

describe('findReplacementRuntime', () => {
  const old = {
    id: 'old-host',
    kind: 'external' as const,
    label: 'Old host',
    provider: 'qwen',
    status: 'offline' as const,
  };

  // 【補足】置き換え待ちの判定:
  // 1) 古いホストがまだ一覧にある間は、新しいホストが居ても undefined（置き換え未完了）。
  // 2) 古いホストが消え、未知の新ホストが online なら、それを返す。
  // 3) 新ホストが待機開始時点で既知（recoveredKnown）なら、置き換え先とはみなさない。
  // 4) 置き換え先 ID（第 4 引数 replacementHostId）が分かっていれば、既知かどうかに関係なくその ID で特定する。
  // 5) ただしその場合も、古いホストが残っている間は undefined。
  it('waits for the selected host to disappear before reporting a new host', () => {
    const next = {
      ...old,
      id: 'new-host',
      label: 'New host',
      status: 'online' as const,
    };
    const known = new Set(['old-host']);

    expect(findReplacementRuntime([old, next], known, old.id)).toBeUndefined();
    expect(findReplacementRuntime([next], known, old.id)).toBe(next);
    const recoveredKnown = new Set([old.id, next.id]);
    expect(
      findReplacementRuntime([next], recoveredKnown, old.id),
    ).toBeUndefined();
    expect(
      findReplacementRuntime([next], recoveredKnown, old.id, next.id),
    ).toBe(next);
    expect(
      findReplacementRuntime([old, next], recoveredKnown, old.id, next.id),
    ).toBeUndefined();
  });
});

describe('parseJoinLink', () => {
  // 【補足】前後の空白を除去し、`/join/<id>` の前をコーディネーターの URL、後ろをワークスペース ID として取り出す。
  it('reads the coordinator and workspace from a join link', () => {
    expect(parseJoinLink(' https://host:4170/join/ws_1 ')).toEqual({
      serverUrl: 'https://host:4170',
      workspaceId: 'ws_1',
    });
    // A coordinator mounted under a path keeps it.
    // サブパス（/qwen など）の下で公開されているコーディネーターは、そのパスを URL に残す（末尾スラッシュは許容）。
    expect(parseJoinLink('http://10.0.0.2:4170/qwen/join/abc-1/')).toEqual({
      serverUrl: 'http://10.0.0.2:4170/qwen',
      workspaceId: 'abc-1',
    });
  });

  // 【補足】CLI の `qwen serve --join` と同じく、それ以外の形式はすべて拒否する（undefined を返す）:
  // 空文字・URL でない・http(s) 以外・認証情報入り・クエリ/フラグメント付き・ID 無し・余分なパス・不正な ID 文字・/join 以外。
  it('refuses anything else, as `qwen serve --join` does', () => {
    for (const link of [
      '',
      'not a url',
      'ftp://host/join/ws',
      'https://user:pw@host/join/ws',
      'https://host/join/ws?x=1',
      'https://host/join/ws#frag',
      'https://host/join/',
      'https://host/join/ws/extra',
      'https://host/join/bad.id',
      'https://host/other/ws',
    ]) {
      expect(parseJoinLink(link)).toBeUndefined();
    }
  });
});

describe('joinCoordinatorCommand', () => {
  // 【補足】「コーディネーターへ参加」用コマンドでも、トークンは環境変数で渡し、リンク中の ' を安全にエスケープすること。
  it('keeps the token in the environment and quotes the link', () => {
    const command = joinCoordinatorCommand(
      "https://host/join/ws'x",
      'secret',
      false,
    );
    expect(command).toBe(
      `QWEN_AGENT_HOST_ENROLLMENT_TOKEN='secret' qwen agents join 'https://host/join/ws'"'"'x'`,
    );
  });

  // 【補足】トークン未入力なら '<token>' のプレースホルダーを表示し、HTTP 許可時は末尾に --allow-http を付けること。
  it('shows a placeholder without a token and the HTTP opt-in when asked', () => {
    const command = joinCoordinatorCommand('http://h/join/ws', '', true);
    expect(command).toContain("QWEN_AGENT_HOST_ENROLLMENT_TOKEN='<token>'");
    expect(command.endsWith(' --allow-http')).toBe(true);
  });
});

describe('runtimePrograms', () => {
  // 【補足】報告されたプログラムのうち既知のもの（qwen / codex / claude など）だけを決まった順序で返す。
  // programs フィールド自体が無い（古いランタイム）ときだけ ['qwen'] を既定とし、空配列なら空のまま返す。
  it('lists reported programs and defaults only an omitted field to Qwen', () => {
    expect(runtimePrograms({ programs: ['codex', 'qwen', 'other'] })).toEqual([
      'qwen',
      'codex',
    ]);
    expect(runtimePrograms({ programs: ['claude'] })).toEqual(['claude']);
    expect(runtimePrograms({})).toEqual(['qwen']);
    expect(runtimePrograms({ programs: [] })).toEqual([]);
    expect(runtimePrograms({ programs: ['other'] })).toEqual([]);
  });
});

describe('joinOutcome', () => {
  // 【補足】デーモンの応答 { connected, saved, saveError } を、保存失敗なら { saveError }（理由不明は ''）、
  // 保存成功や saved フィールド無し（古いデーモン）なら {} に変換すること。
  it('reports why a join was not saved, and nothing for a saved one', () => {
    expect(
      joinOutcome({ connected: true, saved: false, saveError: 'disk full' }),
    ).toEqual({ saveError: 'disk full' });
    expect(joinOutcome({ connected: true, saved: false })).toEqual({
      saveError: '',
    });
    expect(joinOutcome({ connected: true, saved: true })).toEqual({});
    // An older daemon sends no `saved` field; it always claimed the save.
    // 古いデーモンは `saved` フィールドを送らない。その場合は常に保存できたものと扱う。
    expect(joinOutcome({ connected: true })).toEqual({});
    expect(joinOutcome(undefined)).toEqual({});
  });

  // 【補足】recorded（資格情報がこの参加を記録したか）は、明示的な真偽値のときだけ結果に含め、無ければ「不明」として省く。
  it('reports whether the credential recorded the join; silence is unknown', () => {
    expect(
      joinOutcome({
        connected: true,
        saved: false,
        saveError: 'disk full',
        recorded: false,
      }),
    ).toEqual({ saveError: 'disk full', recorded: false });
    // Only an explicit boolean comes through: `true` earns the remedy,
    // `false` drops it, and an older daemon's silence stays unknown.
    // 明示的な真偽値だけを通す: `true` なら対処法（再実行の案内）を表示し、`false` なら省き、
    // 古いデーモンが何も言わない場合は不明のままにする。
    expect(
      joinOutcome({ connected: true, saved: false, recorded: true }),
    ).toEqual({ saveError: '', recorded: true });
    expect(joinOutcome({ connected: true, saved: false })).toEqual({
      saveError: '',
    });
  });
});

describe('connectExistingWith', () => {
  const input = {
    remoteUrl: 'https://worker.example',
    remoteToken: 'remote-token',
    remoteCwd: '/remote',
    serverUrl: 'https://hub.example:4170',
    allowHttp: false,
  };

  // 【補足】connectExistingWith(run, connect) は、ページ共通の実行ラッパー run（成功で true）を通して connect を呼び、
  // 応答を RuntimeJoinOutcome（saveError / workspaceCwd）に変換する関数を返す（高階関数）。
  // ここでは成功した接続の応答から saveError と workspaceCwd を読み取ることを確認する。
  it('reads the answer of a connect that went through', async () => {
    const connect = vi.fn(async () => ({
      connected: true,
      saved: false,
      saveError: 'disk full',
      workspaceCwd: '/remote',
    }));
    const run = async (action: () => Promise<unknown>) => {
      await action();
      return true;
    };

    expect(await connectExistingWith(run, connect)(input)).toEqual({
      saveError: 'disk full',
      workspaceCwd: '/remote',
    });
    expect(connect).toHaveBeenCalledWith(input);
  });

  it.each([
    ['without a workspace', { connected: true }],
    ['with one that is not a path', { connected: true, workspaceCwd: 1 }],
    ['with no body', null],
  ])('reads an answer %s as from no workspace', async (_label, answer) => {
    // 【補足】workspaceCwd が無い・文字列でない・応答本体が null の場合は、ワークスペース不明として {} を返すこと。
    const run = async (action: () => Promise<unknown>) => {
      await action();
      return true;
    };

    expect(
      await connectExistingWith(
        run,
        vi.fn(async () => answer),
      )(input),
    ).toEqual({});
  });

  // 【補足】run が false（失敗）を返したら、応答の内容にかかわらず false を返すこと。
  it('passes on a connect that failed, whatever it answered', async () => {
    const connect = vi.fn(async () => ({ connected: true, saved: false }));
    const run = async (action: () => Promise<unknown>) => {
      await action();
      return false;
    };

    expect(await connectExistingWith(run, connect)(input)).toBe(false);
  });

  // 【補足】第 3 引数の busy コールバックで、接続中は true、終了後に false を通知すること。
  // busyDuring は connect 実行中に記録した busy の状態で、「実行中は true だけが通知済み」であることを確認する。
  it('keeps the page busy while a remote connect runs', async () => {
    const busy: boolean[] = [];
    let busyDuring: boolean[] = [];
    const connect = vi.fn(async () => {
      busyDuring = [...busy];
      return { connected: true, saved: false, saveError: 'disk full' };
    });

    const outcome = await connectExistingWith(
      async (action) => {
        await action();
        return true;
      },
      connect,
      (value) => busy.push(value),
    )(input);

    expect(outcome).toEqual({ saveError: 'disk full' });
    expect(busyDuring).toEqual([true]);
    expect(busy).toEqual([true, false]);
  });
});

describe('joinCoordinatorWith', () => {
  // 【補足】joinCoordinatorWith(join) も同様に、参加 API の応答を RuntimeJoinOutcome に変換する関数を返す。
  it('reads the answer of a join', async () => {
    const join = vi.fn(async () => ({
      connected: true,
      saved: false,
      saveError: 'disk full',
    }));
    const input = {
      serverUrl: 'https://hub.example:4170',
      workspaceId: 'ws_1',
      enrollmentToken: 'join-token',
      allowHttp: false,
    };

    expect(await joinCoordinatorWith(join)(input)).toEqual({
      saveError: 'disk full',
    });
    expect(join).toHaveBeenCalledWith(input);
  });

  it.each([
    ['settles', async () => ({ connected: true })],
    [
      'fails',
      async () => {
        throw new Error('Invalid or expired Agent Host enrollment token.');
      },
    ],
  ] as const)(
    'keeps the page busy while a join runs, until it %s',
    async (_label, answer) => {
      // Leaving the page meanwhile would unmount the dialog that sent it.
      // 【補足】参加が成功しても失敗しても、実行中は busy=true、終わったら必ず busy=false にすること（try/finally 相当）。
      // その間にページを離れると、送信元のダイアログがアンマウントされてしまう（だからページを busy にしておく）。
      const busy: boolean[] = [];
      let busyDuring: boolean[] = [];
      const join = vi.fn(async () => {
        busyDuring = [...busy];
        return answer();
      });

      await joinCoordinatorWith(join, (value) => busy.push(value))({
        serverUrl: 'https://hub.example:4170',
        workspaceId: 'ws_1',
        enrollmentToken: 'join-token',
        allowHttp: false,
      }).catch(() => undefined);

      expect(busyDuring).toEqual([true]);
      expect(busy).toEqual([true, false]);
    },
  );
});

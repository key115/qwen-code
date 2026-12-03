import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionAttachmentReference,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getSourceEntries, getSourcesByTurn, sourceKey } from './sourceEntries';

// 【補足】このファイルの役割: ./sourceEntries.ts の「会話のどのターン（ユーザーの 1 回の発言から始まる
// やり取り）でどの情報源（source）が使われたか」を対応付けるロジック（getSourcesByTurn）の単体テスト。
// 情報源とは、エージェントが record_source ツールで登録した URL・ワークスペース内ファイル・添付のこと。
// ターンごとの対応結果は MessageList.tsx で各ターンの「参照元」表示（TurnSources.tsx）に使われる。
// 対応付けの根拠になるのは次の 3 つだけで、本文中のリンクや脚注からは推測しない:
// 1. 完了した record_source ツール呼び出し（返された ID、なければ引数の locator で照合）
// 2. ユーザーが添付した画像・ファイル
// 3. ホスト（Web Shell を埋め込むアプリ）が明示的に渡す references

// 【補足】以下はテスト用の固定データとヘルパー。
// - link / file: URL 型とワークスペースファイル型の情報源（ID は 64 桁の hex を模した文字列）
// - attachment: 添付画像の参照
// - user(id): 新しいターンを開始するユーザーメッセージ
// - record(source, options): その情報源を登録する record_source ツール呼び出し（tool_group）を作る。
//   options で status やキャンセル状態などを上書きして、除外条件を試せる。
// - ids(map, turn): 結果の Map から指定ターンの情報源キー一覧を取り出す（見つからなければ空配列）

const cwd = '/workspace';
const link: SessionSource = {
  id: 'a'.repeat(64),
  kind: 'link',
  title: 'Web guide',
  locator: { type: 'url', url: 'https://example.com/guide' },
  createdAt: '2025-01-01',
  updatedAt: '2025-01-01',
};
const file: SessionSource = {
  ...link,
  id: 'b'.repeat(64),
  kind: 'file',
  title: 'Guide file',
  locator: { type: 'workspace_file', workspacePath: 'docs/guide.md' },
  workspaceCwd: cwd,
};
const attachment: DaemonSessionAttachmentReference = {
  attachmentId: 'photo.png',
  type: 'image',
  mimeType: 'image/png',
  size: 1,
};
const user = (id: string): Message => ({
  role: 'user',
  id,
  content: 'Question.',
});
function record(
  source: SessionSource,
  options: Partial<ACPToolCall> = {},
): Message {
  return {
    role: 'tool_group',
    id: `tools-${source.id}`,
    tools: [
      {
        callId: 'call',
        toolName: 'record_source',
        status: 'completed',
        args: { title: source.title, locator: source.locator },
        rawOutput: `Reference added: ${source.id}`,
        ...options,
      },
    ],
  };
}
const ids = (
  map: ReadonlyMap<
    string,
    readonly ReturnType<typeof getSourceEntries>[number][]
  >,
  turn: string,
) => map.get(turn)?.map(sourceKey) ?? [];

describe('turn source associations', () => {
  // 【補足】同じ情報源が複数ターンで登録されれば各ターンに数え、同一ターン内の重複は 1 回にまとめる。
  // 並び順は登録順ではなくパネル（entries）の順（link → file）。updatedAt などの時刻で判断しないことも確認。
  it('counts explicitly reused sources in every turn, in panel order, without relying on timestamps', () => {
    const entries = getSourceEntries([link, file], []);
    const map = getSourcesByTurn(
      [
        user('one'),
        record(file),
        record(link),
        record(link),
        user('two'),
        record(link),
      ],
      entries,
      cwd,
      'session',
    );
    expect(ids(map, 'one')).toEqual([link.id, file.id]);
    expect(ids(map, 'two')).toEqual([link.id]);
    expect(link.updatedAt).toBe('2025-01-01');
  });

  // 【補足】アシスタントの回答に同じ URL のリンクや脚注があっても、ツール登録がなければ対応付けない。
  // 本文の解析に頼ると誤検出が起きるため、明示的な記録だけを根拠にする設計。
  it('never counts a footnote, a bare link or an unassociated panel entry', () => {
    const map = getSourcesByTurn(
      [
        user('one'),
        {
          role: 'assistant',
          id: 'answer',
          content:
            'See [guide](https://example.com/guide)[^1].\n\n[^1]: A note.',
        },
      ],
      getSourceEntries([link, file], []),
      cwd,
      'session',
    );
    expect(ids(map, 'one')).toEqual([]);
  });

  // 【補足】完了（completed）していない record_source 呼び出しは数えない（登録が成功した保証がない）。
  it.each(['pending', 'in_progress', 'failed'] as const)(
    'excludes %s tool registrations',
    (status) => {
      expect(
        ids(
          getSourcesByTurn(
            [user('one'), record(link, { status })],
            getSourceEntries([link], []),
            cwd,
            'session',
          ),
          'one',
        ),
      ).toEqual([]);
    },
  );

  // 【補足】除外されるケースをまとめて検証:
  // - 最初の user より前にある記録（所属ターンが読み込まれていない）
  // - キャンセル済み（wasCancelled）
  // - サブエージェント内の呼び出し（parentToolCallId あり）
  // - record_source 以外のツール（web_search）
  it('excludes cancelled, nested and unrelated tools and records without a loaded turn', () => {
    const tools = [
      record(link),
      user('one'),
      record(link, { wasCancelled: true }),
      record(link, { parentToolCallId: 'agent' }),
      record(link, { toolName: 'web_search' }),
    ];
    expect(
      ids(
        getSourcesByTurn(tools, getSourceEntries([link], []), cwd, 'session'),
        'one',
      ),
    ).toEqual([]);
  });

  // 【補足】過去のツール記録に link があっても、現在のパネル（entries）に link が無ければ（削除済み）表示しない。
  // 記録からの情報源の復元はせず、あくまで現在の一覧との積集合を取る。
  it('intersects old records with the current panel and never reconstructs deleted sources', () => {
    expect(
      ids(
        getSourcesByTurn(
          [user('one'), record(link)],
          getSourceEntries([file], []),
          cwd,
          'session',
        ),
        'one',
      ),
    ).toEqual([]);
  });

  // 【補足】セッションをフォーク（複製）すると情報源の ID が変わり、記録中の ID では照合できない。
  // その場合は locator（ここでは 'docs/./extra/../guide.md' を正規化した 'docs/guide.md'）で照合する。
  // ただしワークスペースファイルは、情報源の workspaceCwd が現在の cwd と一致する場合だけ照合する
  // （別ワークスペース '/other' や cwd 不明（undefined）では、同名パスでも別ファイルなので対応付けない）。
  it('falls back to normalized locators for forked IDs with matching workspace authority', () => {
    const copied = { ...file, id: 'c'.repeat(64) };
    const messages = [
      user('one'),
      record(file, {
        args: {
          locator: {
            type: 'workspace_file',
            workspacePath: 'docs/./extra/../guide.md',
          },
        },
      }),
    ];
    expect(
      ids(
        getSourcesByTurn(messages, getSourceEntries([copied], []), cwd, 'fork'),
        'one',
      ),
    ).toEqual([copied.id]);
    expect(
      ids(
        getSourcesByTurn(
          messages,
          getSourceEntries([copied], []),
          '/other',
          'fork',
        ),
        'one',
      ),
    ).toEqual([]);
    expect(
      ids(
        getSourcesByTurn(
          messages,
          getSourceEntries([copied], []),
          undefined,
          'fork',
        ),
        'one',
      ),
    ).toEqual([]);
  });

  // 【補足】URL の照合では大文字ホスト名や既定ポート（:443）を正規化して同一とみなす。
  // 一方、アンカー（#other）が違う URL は別の場所として扱い、同一視しない。
  // rawOutput: undefined にして、返された ID ではなく locator で照合される経路を通している。
  it('normalizes URL locators without stripping anchors or merging distinct locations', () => {
    const copy = { ...link, id: 'd'.repeat(64) };
    const messages = [
      user('one'),
      record(link, {
        rawOutput: undefined,
        args: {
          locator: { type: 'url', url: 'https://EXAMPLE.com:443/guide' },
        },
      }),
    ];
    expect(
      ids(
        getSourcesByTurn(messages, getSourceEntries([copy], []), cwd, 'fork'),
        'one',
      ),
    ).toEqual([copy.id]);
    expect(
      ids(
        getSourcesByTurn(
          messages,
          getSourceEntries(
            [
              {
                ...copy,
                locator: {
                  type: 'url',
                  url: 'https://example.com/guide#other',
                },
              },
            ],
            [],
          ),
          cwd,
          'fork',
        ),
        'one',
      ),
    ).toEqual([]);
  });

  // 【補足】添付が情報源としても登録済み（locator.type === 'attachment'）なら、パネル同様に 1 件にまとめる。
  // entries は「登録済み情報源」＋「未登録の添付 other.png」の 2 件（同じ添付の重複も除去）。
  // ユーザーメッセージの添付画像は、登録済みなら情報源 ID、未登録なら 'attachment:<ID>' として対応付き、
  // どちらにも無い unknown.png は無視される。
  it('uses the same registered/attachment fallback deduplication as the Sources panel', () => {
    const registered: SessionSource = {
      ...file,
      locator: { type: 'attachment', attachmentId: attachment.attachmentId },
    };
    const orphan = { ...attachment, attachmentId: 'other.png' };
    const entries = getSourceEntries(
      [registered],
      [attachment, attachment, orphan],
    );
    expect(entries).toHaveLength(2);
    const messages: Message[] = [
      {
        ...user('one'),
        role: 'user',
        images: [
          {
            data: '',
            mimeType: 'image/png',
            attachmentId: attachment.attachmentId,
          },
          { data: '', mimeType: 'image/png', attachmentId: 'other.png' },
          { data: '', mimeType: 'image/png', attachmentId: 'unknown.png' },
        ],
      },
    ];
    expect(
      ids(getSourcesByTurn(messages, entries, cwd, 'session'), 'one'),
    ).toEqual([registered.id, 'attachment:other.png']);
  });

  // 【補足】ホストから渡される references の検証。採用されるのは
  // 「同じセッション」「読み込み済みのターン」「現存する情報源」の 3 条件を満たすものだけで、重複は 1 件にまとめる。
  // 存在しないターン 'unloaded' に対して Map のエントリを新規作成しないことも確認している。
  it('accepts host references only for the specified session, loaded turn and existing source', () => {
    const map = getSourcesByTurn(
      [user('one'), user('two')],
      getSourceEntries([link, file], []),
      cwd,
      'session',
      [
        { sessionId: 'session', turnId: 'one', sourceId: link.id },
        { sessionId: 'session', turnId: 'one', sourceId: link.id },
        { sessionId: 'other', turnId: 'two', sourceId: file.id },
        { sessionId: 'session', turnId: 'unloaded', sourceId: file.id },
        { sessionId: 'session', turnId: 'two', sourceId: 'deleted' },
      ],
    );
    expect(ids(map, 'one')).toEqual([link.id]);
    expect(ids(map, 'two')).toEqual([]);
    expect(map.has('unloaded')).toBe(false);
  });
});

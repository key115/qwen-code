// 【補足】このファイルの役割: DingTalk の「インタラクティブカード」（ボタンやフォームを持つメッセージ）に
// 関する型定義と、入力値のパース／検証を行う。
// - parseDingtalkInteractiveCardConfig: チャネル設定の interactiveCards を検証して既定値を補う。
//   DingtalkAdapter.ts のコンストラクタから呼ばれる。不正値は例外で起動時に知らせる。
// - parseDingtalkCardCallback / parseDingtalkCardActorId: カードのボタン押下などのコールバック
//   （DingTalk Stream の TOPIC_CARD）を正規化する。DingtalkAdapter.ts の onCardCallback() から呼ばれる。
// - DingtalkCardCallbackResult: permission-card-controller.ts / question-card-controller.ts /
//   status-card-controller.ts の claim 系メソッドが返す「処理結果」の型。

// 【補足】正規化済みのカード設定。ステータスカード（作業状況表示）、質問カード（エージェントからの質問）、
// 権限カード（ツール実行の許可確認）を個別に有効化でき、後者 2 つは回答待ちのタイムアウトを持つ。
export interface DingtalkInteractiveCardConfig {
  enabled: boolean;
  statusCard: { enabled: boolean };
  questionCard: { enabled: boolean; timeoutMs: number };
  permissionCard: { enabled: boolean; timeoutMs: number };
}

// 【補足】正規化後のカードコールバック。
// - outTrackId: どのカードか（送信時に付けた追跡 ID）
// - actionId: 押されたボタン等の ID（例: 'btn_stop'）
// - actorId: 操作したユーザー ID（権限チェックに使う）
// - formData: フォーム入力値。hasBusinessPayload はフォーム／キャンセル情報が含まれていたか
// - isCancel: ユーザーがキャンセル（user_cancel）を選んだか
export interface DingtalkCardCallback {
  outTrackId: string;
  actionId: string;
  actorId: string;
  formData: Record<string, unknown>;
  hasBusinessPayload?: boolean;
  isCancel?: boolean;
}

// 【補足】判別可能なユニオン型（discriminated union）。kind の値で残りのフィールドが決まり、
// `if (result.kind === 'accepted')` のように分岐すると TypeScript が型を自動で絞り込む。
// - accepted: 処理を引き受けた。execute() は DingTalk への ACK 応答の「後」で非同期実行される。
// - forbidden: 操作者に権限が無い。target のチャットに注意メッセージを送るために使う。
// - ignored: このコントローラーの担当ではない／無効なコールバック。
export type DingtalkCardCallbackResult =
  | { kind: 'accepted'; execute: () => Promise<void> }
  | {
      kind: 'forbidden';
      actorId: string;
      target: { chatId: string; isGroup: boolean };
    }
  | { kind: 'ignored'; actorId?: string };

export const DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM = 0;
// Node clamps setTimeout delays above 2^31 - 1 ms to 1 ms, which would
// expire cards instantly; cap parsed timeouts at that maximum instead.
// Node は 2^31 - 1 ms を超える setTimeout の遅延を 1 ms に丸めてしまい、カードが即座に
// 期限切れになる。そのためパースしたタイムアウトはこの最大値で頭打ちにする。
// 【補足】TIMEOUT_EXCLUSIVE_MINIMUM は「この値より大きいこと」（0 は不可）を表す下限。
// index.ts からも参照され、設定スキーマ側の検証と揃えている。既定の回答待ちは 270 秒（4.5 分）。
export const DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS = 2_147_483_647;
const DEFAULT_QUESTION_TIMEOUT_MS = 270_000;

// 【補足】unknown 型の値が「プレーンなオブジェクト」なら Record として返す（null・配列は除外）。
// unknown は Java の Object に近いが、型を確かめるまでプロパティにアクセスできない安全な型。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】DingTalk のコールバックではネストしたオブジェクトが JSON 文字列として埋め込まれて
// 届くことがあるため、文字列なら JSON.parse してからオブジェクト判定する。パース失敗は undefined。
function parseEmbeddedRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  if (typeof value !== 'string') {
    return asRecord(value);
  }
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function parseBooleanLike(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

// 【補足】省略時は fallback、真偽値以外なら設定ミスとして例外（path はエラーメッセージ用の設定パス）。
function optionalBoolean(
  value: unknown,
  path: string,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new Error(`DingTalk interactiveCards.${path} must be a boolean.`);
  }
  return value;
}

export function parseDingtalkInteractiveCardConfig(
  value: unknown,
): DingtalkInteractiveCardConfig {
  if (value !== undefined && !asRecord(value)) {
    throw new Error('DingTalk interactiveCards must be an object.');
  }
  // 【補足】interactiveCards を書いていれば（enabled を省略しても）有効、書いていなければ無効が既定。
  // 各カードの enabled は省略時 true。
  const configured = value !== undefined;
  const root = asRecord(value) ?? {};
  const status = asRecord(root['statusCard']);
  const question = asRecord(root['questionCard']);
  const permission = asRecord(root['permissionCard']);
  if (root['statusCard'] !== undefined && !status) {
    throw new Error('DingTalk interactiveCards.statusCard must be an object.');
  }
  if (root['questionCard'] !== undefined && !question) {
    throw new Error(
      'DingTalk interactiveCards.questionCard must be an object.',
    );
  }
  if (root['permissionCard'] !== undefined && !permission) {
    throw new Error(
      'DingTalk interactiveCards.permissionCard must be an object.',
    );
  }
  const questionTimeoutMs =
    question?.['timeoutMs'] === undefined
      ? DEFAULT_QUESTION_TIMEOUT_MS
      : question['timeoutMs'];
  if (
    typeof questionTimeoutMs !== 'number' ||
    !Number.isFinite(questionTimeoutMs) ||
    questionTimeoutMs <= DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM
  ) {
    throw new Error(
      'DingTalk interactiveCards.questionCard.timeoutMs must be a finite positive number.',
    );
  }
  const permissionTimeoutMs =
    permission?.['timeoutMs'] === undefined
      ? DEFAULT_QUESTION_TIMEOUT_MS
      : permission['timeoutMs'];
  if (
    typeof permissionTimeoutMs !== 'number' ||
    !Number.isFinite(permissionTimeoutMs) ||
    permissionTimeoutMs <= DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM
  ) {
    throw new Error(
      'DingTalk interactiveCards.permissionCard.timeoutMs must be a finite positive number.',
    );
  }
  return {
    enabled: optionalBoolean(root['enabled'], 'enabled', configured),
    statusCard: {
      enabled: optionalBoolean(status?.['enabled'], 'statusCard.enabled', true),
    },
    questionCard: {
      enabled: optionalBoolean(
        question?.['enabled'],
        'questionCard.enabled',
        true,
      ),
      timeoutMs: Math.min(
        questionTimeoutMs,
        DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS,
      ),
    },
    permissionCard: {
      enabled: optionalBoolean(
        permission?.['enabled'],
        'permissionCard.enabled',
        true,
      ),
      timeoutMs: Math.min(
        permissionTimeoutMs,
        DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS,
      ),
    },
  };
}

// 【補足】DingTalk のカードコールバックの生データ（形がばらつく）から必要な値を探し出す。
// 1. ルートを取得し、value / content に埋め込まれた JSON と、各所の cardPrivateData も展開する。
// 2. 探索順は value → content → cardPrivateData → ルート（先に見つかった値を採用）。
// 3. actionId は cardPrivateData.actionIds[0] を優先し、無ければ actionValue / eventKey / actionId。
// 4. outTrackId・actionId・actorId のどれかが欠けたら undefined（呼び出し側で ignored 扱い）。
// 5. params / formData（または params.form）からフォーム値と user_cancel を取り出す。
export function parseDingtalkCardCallback(
  value: unknown,
): DingtalkCardCallback | undefined {
  const root = parseEmbeddedRecord(value);
  if (!root) return undefined;
  const embeddedValue = parseEmbeddedRecord(root['value']);
  const embeddedContent = parseEmbeddedRecord(root['content']);
  const privateSources = [embeddedValue, embeddedContent, root]
    .map((source) => parseEmbeddedRecord(source?.['cardPrivateData']))
    .filter(
      (source): source is Record<string, unknown> => source !== undefined,
    );
  // 【補足】`(source): source is Record<...>` は型ガード（type predicate）。filter 後の配列から
  // undefined が除かれたことをコンパイラに伝える。
  const sources = [
    embeddedValue,
    embeddedContent,
    ...privateSources,
    root,
  ].filter((source): source is Record<string, unknown> => source !== undefined);
  const pickString = (...keys: string[]): string | undefined => {
    for (const source of sources) {
      for (const key of keys) {
        const candidate = source[key];
        if (typeof candidate === 'string' && candidate.trim()) {
          return candidate.trim();
        }
      }
    }
    return undefined;
  };
  const privateData = privateSources[0];
  const actionIds = privateData?.['actionIds'];
  const actionId =
    (Array.isArray(actionIds) &&
    typeof actionIds[0] === 'string' &&
    actionIds[0].trim()
      ? actionIds[0].trim()
      : undefined) ?? pickString('actionValue', 'eventKey', 'actionId');
  const outTrackId = pickString('outTrackId');
  const actorId = parseDingtalkCardActorId(root);
  if (!outTrackId || !actionId || !actorId) return undefined;
  const params = sources
    .map((source) => parseEmbeddedRecord(source['params']))
    .find((source) => source !== undefined);
  const formData = sources
    .flatMap((source) => [
      parseEmbeddedRecord(source['formData']),
      parseEmbeddedRecord(parseEmbeddedRecord(source['params'])?.['form']),
    ])
    .find((source) => source !== undefined);
  // 【補足】hasOwnProperty.call は、オブジェクト自身が user_cancel キーを持つかを
  // プロトタイプ汚染の影響を受けずに調べる定番の書き方。
  const hasCancelField =
    params !== undefined &&
    Object.prototype.hasOwnProperty.call(params, 'user_cancel');
  return {
    outTrackId,
    actionId,
    actorId,
    formData: formData ?? {},
    hasBusinessPayload: formData !== undefined || hasCancelField,
    isCancel: hasCancelField && parseBooleanLike(params['user_cancel']),
  };
}

// 【補足】操作者 ID を userId → senderStaffId → senderId の順で探す。コールバック全体の
// パースに失敗しても、権限エラー通知などのために操作者だけは特定したい場面で使われる。
export function parseDingtalkCardActorId(value: unknown): string | undefined {
  const root = parseEmbeddedRecord(value);
  if (!root) return undefined;
  return ['userId', 'senderStaffId', 'senderId']
    .map((key) => root[key])
    .find(
      (candidate): candidate is string =>
        typeof candidate === 'string' && candidate.trim().length > 0,
    )
    ?.trim();
}

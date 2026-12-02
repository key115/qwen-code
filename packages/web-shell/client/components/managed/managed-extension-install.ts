// 【補足】このファイルの役割: 拡張機能パッケージ（skill / extension / mcp）をセッションへ
// インストールする多段階処理を、途中で中断・再読み込みされても再開できる形で実装する。
// 呼び出し元は ManagedExtensionInstaller.tsx。インストールは次の 3 段階（stage）で進む:
//   1. publish  : パッケージ（またはランタイム上のスキルのスナップショット）をワークスペースに公開
//   2. settings : 必要なら拡張機能の設定値を保存して settingsRevision を得る
//   3. apply    : セッションの拡張機能構成に新しいピン（pin = id + revision + digest）を適用
// 各段階は冪等キー（publishKey / settingsKey / applyKey）付きで送るため、同じコマンドを
// 再実行しても二重実行されず、lookup* API で「前回の送信結果」を回収して続きから進められる。
// 進行状況（ManagedExtensionInstallCommand）は呼び出し側がストレージに保存し、
// parseManagedExtensionInstall() で厳格に検証して復元する。
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type {
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
} from './managed-agent-provider';
import type {
  ManagedExtensionImportMetadata,
  ManagedExtensionPackageOperation,
  ManagedExtensionPin,
  ManagedExtensionSnapshot,
  ManagedRuntimeSkillImport,
} from './managed-extension-types';
import { isManagedExtensionPins } from './managed-extension-types';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { managedRequestId } from './managed-session-storage';

// 【補足】NonNullable<T> は T から null/undefined を除く組み込み型。provider.extensions が
// 存在する前提の型として使う。
type Management = NonNullable<ManagedAgentProvider['extensions']>;

// 【補足】保存・再開可能なインストールコマンド。expected*Revision は楽観的排他制御用、
// pin は publish 完了後に確定するパッケージ固定情報、applySubmitted は apply を送信済みかどうか
// （送信済みなのに結果が見つからない場合は「結果不明」として回復処理が必要になる）。
export interface ManagedExtensionInstallCommand {
  version: 1;
  workspaceId: string;
  sessionId: string;
  metadata: ManagedExtensionImportMetadata;
  extensionId?: string;
  expectedConfigRevision: number;
  extensions: ManagedExtensionPin[];
  expectedSettingsRevision: number;
  settingsKeys: string[];
  keepSettingsRevision?: number;
  publishKey: string;
  settingsKey: string;
  applyKey: string;
  stage: 'publish' | 'settings' | 'apply';
  pin?: ManagedExtensionPin;
  runtimeSnapshot?: ManagedRuntimeSkillImport;
  applySubmitted?: boolean;
}

// 【補足】再開時に元の入力（パッケージファイル本体や設定値）が必要なことを示す例外。
// ファイル（Blob）や秘密を含みうる設定値は保存しないため、UI はこの例外を受けてユーザーに再入力を求める。
export class ManagedExtensionInstallInputRequired extends Error {
  constructor(readonly input: 'source' | 'settings') {
    super(`The original ${input} input is required.`);
  }
}

// 【補足】パッケージの SHA-256 ダイジェスト（16 進文字列）を計算する。100 MiB 超は拒否。
// 再開時に「同じファイルが再選択されたか」を確認する用途にも使われる。
export async function managedExtensionSourceDigest(source: Blob) {
  if (source.size > 100 * 1024 * 1024)
    throw new Error('Managed package exceeds 100 MiB');
  return bytesToHex(sha256(new Uint8Array(await source.arrayBuffer())));
}

// 【補足】新しいインストールコマンドを作る。現在の構成スナップショットの revision と拡張機能一覧を
// 記録し、共通のリクエスト ID から段階ごとの冪等キーを派生させる。structuredClone は深いコピー。
export function createManagedExtensionInstall(
  input: Pick<
    ManagedExtensionInstallCommand,
    | 'workspaceId'
    | 'sessionId'
    | 'metadata'
    | 'extensionId'
    | 'expectedSettingsRevision'
    | 'settingsKeys'
    | 'keepSettingsRevision'
    | 'runtimeSnapshot'
  >,
  snapshot: ManagedExtensionSnapshot,
): ManagedExtensionInstallCommand {
  if (snapshot.sessionId !== input.sessionId)
    throw new Error('The installation target changed.');
  const key = managedRequestId();
  return {
    ...input,
    metadata: structuredClone(input.metadata),
    settingsKeys: [...input.settingsKeys].sort(),
    version: 1,
    expectedConfigRevision: snapshot.revision,
    extensions: structuredClone(snapshot.extensions),
    publishKey: `${key}:publish`,
    settingsKey: `${key}:settings`,
    applyKey: `${key}:apply`,
    stage: 'publish',
  };
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

// 【補足】保存済み JSON 文字列をコマンドとして復元する。未知のキー、型・範囲・形式（正規表現）の
// 不一致、対象ワークスペース/セッションの不一致があれば undefined を返して破棄する。
// 保存領域の値は改ざん・旧形式の可能性があるため、外部入力と同等に厳しく検証している。
// 旧形式で applySubmitted が無い apply 段階のコマンドは、安全側に倒して「送信済み」とみなす。
export function parseManagedExtensionInstall(
  raw: string,
  workspaceId: string,
  sessionId: string,
): ManagedExtensionInstallCommand | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const command = value as ManagedExtensionInstallCommand;
    const metadata = command.metadata;
    if (
      Object.keys(command).some(
        (key) =>
          ![
            'version',
            'workspaceId',
            'sessionId',
            'metadata',
            'extensionId',
            'expectedConfigRevision',
            'extensions',
            'expectedSettingsRevision',
            'settingsKeys',
            'keepSettingsRevision',
            'publishKey',
            'settingsKey',
            'applyKey',
            'stage',
            'pin',
            'runtimeSnapshot',
            'applySubmitted',
          ].includes(key),
      ) ||
      command.version !== 1 ||
      command.workspaceId !== workspaceId ||
      command.sessionId !== sessionId ||
      !safeInteger(command.expectedConfigRevision) ||
      !safeInteger(command.expectedSettingsRevision) ||
      !isManagedExtensionPins(command.extensions) ||
      !['publish', 'settings', 'apply'].includes(command.stage) ||
      [command.publishKey, command.settingsKey, command.applyKey].some(
        (key) => typeof key !== 'string' || !/^[\w:-]{1,512}$/.test(key),
      ) ||
      !Array.isArray(command.settingsKeys) ||
      command.settingsKeys.length > 128 ||
      command.settingsKeys.some(
        (key) =>
          typeof key !== 'string' ||
          !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key),
      ) ||
      new Set(command.settingsKeys).size !== command.settingsKeys.length ||
      (command.keepSettingsRevision !== undefined &&
        !safeInteger(command.keepSettingsRevision, 1)) ||
      (command.extensionId !== undefined &&
        !/^ext_[a-f0-9-]{36}$/.test(command.extensionId)) ||
      (command.pin !== undefined && !isManagedExtensionPins([command.pin])) ||
      (command.applySubmitted !== undefined &&
        typeof command.applySubmitted !== 'boolean')
    )
      return;
    if (command.runtimeSnapshot !== undefined) {
      const source = command.runtimeSnapshot;
      if (
        !source ||
        typeof source !== 'object' ||
        Array.isArray(source) ||
        Object.keys(source).some(
          (key) =>
            ![
              'sessionId',
              'owner',
              'operationId',
              'preparationId',
              'sourceDigest',
              'byteLength',
              'target',
            ].includes(key),
        ) ||
        source.sessionId !== sessionId ||
        !source.owner ||
        typeof source.owner !== 'object' ||
        Object.keys(source.owner).sort().join(',') !== 'bindingId,generation' ||
        typeof source.owner.bindingId !== 'string' ||
        !source.owner.bindingId ||
        typeof source.owner.generation !== 'string' ||
        !/^\d+$/.test(source.owner.generation) ||
        typeof source.operationId !== 'string' ||
        !/^[\w:-]{1,256}$/.test(source.operationId) ||
        typeof source.preparationId !== 'string' ||
        !/^[\w:-]{1,256}$/.test(source.preparationId) ||
        source.sourceDigest !== metadata.sourceDigest ||
        !safeInteger(source.byteLength) ||
        source.byteLength > 100 * 1024 * 1024 ||
        JSON.stringify(source.target) !== JSON.stringify(metadata.target)
      )
        return;
    }
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      Object.keys(metadata).some(
        (key) =>
          ![
            'sourceKind',
            'target',
            'sourceDigest',
            'compilerVersion',
            'packageName',
          ].includes(key),
      ) ||
      !['skill', 'extension', 'mcp'].includes(metadata.sourceKind) ||
      metadata.compilerVersion !== 1 ||
      !/^[a-f0-9]{64}$/.test(metadata.sourceDigest) ||
      !metadata.target ||
      typeof metadata.target !== 'object' ||
      Object.keys(metadata.target).sort().join(',') !== 'arch,platform' ||
      !['linux', 'darwin'].includes(metadata.target.platform) ||
      !['x64', 'arm64', 'any'].includes(metadata.target.arch) ||
      (metadata.packageName !== undefined &&
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(metadata.packageName))
    )
      return;
    if (command.stage === 'apply' && command.applySubmitted === undefined)
      command.applySubmitted = true;
    return command;
  } catch {
    return;
  }
}

// 【補足】lookup 系 API 呼び出しのラッパー。404（該当操作なし＝未送信）は undefined に変換し、
// それ以外のエラーはそのまま再送出する。
async function lookup<T>(request: () => Promise<T>): Promise<T | undefined> {
  try {
    return await request();
  } catch (cause) {
    if (cause instanceof JavaManagedAgentHttpError && cause.status === 404)
      return;
    throw cause;
  }
}

// 【補足】構成変更操作がまだ確定していない（回復待ちを含む）か。active は完了、
// apply モードでの failed は「失敗で確定」とみなし、それ以外の状態を保留中とする。
export function isManagedExtensionConfigurationPending(
  snapshot: ManagedExtensionSnapshot,
) {
  const operation = snapshot.operation;
  return (
    !!operation &&
    operation.state !== 'active' &&
    !(operation.state === 'failed' && operation.mode === 'apply')
  );
}

// 【補足】apply がサーバーに確実に拒否された（＝実行されていない）エラーかどうか。
// 400 invalid_request または 409 の構成リビジョン競合。この場合は applySubmitted を戻してよい。
export function isManagedExtensionApplyRejected(cause: unknown) {
  return (
    cause instanceof JavaManagedAgentHttpError &&
    ((cause.status === 400 && cause.code === 'invalid_request') ||
      (cause.status === 409 &&
        cause.code === 'extension_config_revision_conflict'))
  );
}

// 【補足】前回の apply の結果を確認したうえで現在の構成を取得する。前回送信済みなのに操作が
// 見つからない、または前回操作が保留中なら例外（回復が先）。現在の構成が保留中でも例外。
// `!`（非 null アサーション）は lookupApplyOperation が存在することを開発者が保証する記法。
export async function queryManagedExtensionApplyReview(
  management: Management,
  sessionId: string,
  key: string,
  submitted: boolean,
  options: ManagedAgentRequestOptions,
) {
  const original = await lookup(() =>
    management.lookupApplyOperation!(sessionId, key, options),
  );
  options.signal?.throwIfAborted();
  if (
    (!original?.operation && submitted) ||
    (original && isManagedExtensionConfigurationPending(original))
  )
    throw new Error(
      'The original configuration outcome still requires recovery.',
    );
  const current = await management.query(sessionId, options);
  options.signal?.throwIfAborted();
  if (
    current.sessionId !== sessionId ||
    isManagedExtensionConfigurationPending(current)
  )
    throw new Error('Configuration is pending.');
  return current;
}

// 【補足】apply が競合等で失敗した後の「見直し」。既に目的の構成が有効なら undefined、
// そうでなければ最新の構成 revision・一覧と新しい applyKey で apply をやり直すコマンドを返す。
export async function reviewManagedExtensionInstall(
  management: Management,
  command: ManagedExtensionInstallCommand,
  options: ManagedAgentRequestOptions,
) {
  const current = await queryManagedExtensionApplyReview(
    management,
    command.sessionId,
    command.applyKey,
    command.applySubmitted === true,
    options,
  );
  if (isManagedExtensionInstallActive(command, current)) return;
  return {
    ...command,
    expectedConfigRevision: current.revision,
    extensions: current.extensions,
    applyKey: `${managedRequestId()}:apply`,
    applySubmitted: false,
  };
}

// 【補足】確定（settled）した公開操作の結果からピンを作る。未確定なら例外。
function packagePin(operation: ManagedExtensionPackageOperation) {
  const pin = {
    extensionId: operation.extensionId,
    packageRevision: operation.revision,
    packageDigest: operation.packageDigest,
  };
  if (operation.state !== 'settled' || !isManagedExtensionPins([pin]))
    throw new Error('The package publication has not settled.');
  return pin as ManagedExtensionPin;
}

// 【補足】セッションの現在の構成が、このコマンドで意図した構成（既存ピン＋新ピン）と
// 完全一致し、かつ apply 操作が active かどうか。インストール済みかの判定に使う。
export function isManagedExtensionInstallActive(
  command: ManagedExtensionInstallCommand,
  snapshot: ManagedExtensionSnapshot,
) {
  if (
    !command.pin ||
    snapshot.operation?.state !== 'active' ||
    snapshot.operation.mode !== 'apply'
  )
    return false;
  const expected = [
    ...command.extensions.filter(
      (pin) => pin.extensionId !== command.pin!.extensionId,
    ),
    command.pin,
  ];
  if (
    snapshot.extensions.length !== expected.length ||
    !expected.every((pin) =>
      snapshot.extensions.some(
        (entry) =>
          entry.extensionId === pin.extensionId &&
          entry.packageRevision === pin.packageRevision &&
          entry.packageDigest === pin.packageDigest &&
          entry.settingsRevision === pin.settingsRevision,
      ),
    )
  )
    return false;
  return true;
}

// 【補足】インストールを現在の段階から最後まで進めるメイン関数。progress はコマンドが
// 更新されるたびに呼ばれ、呼び出し側がそれを保存して中断・再開に備える。
// 手順:
//   1. pin が未確定なら、publish の前回結果を lookup。未確定ならランタイムスキル取込か
//      パッケージ取込を（同じ publishKey で）実行し、pin を確定して settings 段階へ。
//   2. settings 段階: 設定キーがあれば保存（前回結果を lookup してから）、既存設定を維持する
//      指定なら keepSettingsRevision を pin に入れ、apply 段階へ。
//   3. apply: 前回の apply 操作があればその結果を返す（未完了なら resume）。無ければ
//      新しいピン一覧（同一拡張の旧ピンは置き換え、最大 32 件）で apply を送信する。
export async function continueManagedExtensionInstall(
  management: Management,
  input: ManagedExtensionInstallCommand,
  source: Blob | undefined,
  settings: Record<string, string> | undefined,
  options: ManagedAgentRequestOptions,
  progress: (command: ManagedExtensionInstallCommand) => void,
): Promise<ManagedExtensionSnapshot> {
  if (
    (!management.importPackage && !management.importRuntimeSkill) ||
    !management.lookupPackageOperation ||
    !management.lookupApplyOperation
  )
    throw new Error('Managed installation is unavailable.');
  let command = structuredClone(input);
  // 【補足】中断チェック → コマンド更新 → progress 通知 をまとめた内部ヘルパー。
  const save = (change: Partial<ManagedExtensionInstallCommand>) => {
    options.signal?.throwIfAborted();
    command = { ...command, ...change };
    progress(command);
  };
  if (!command.pin) {
    options.signal?.throwIfAborted();
    let published = await lookup(() =>
      management.lookupPackageOperation!(
        command.workspaceId,
        'publish',
        command.publishKey,
        options,
      ),
    );
    if (published?.state !== 'settled') {
      if (command.runtimeSnapshot) {
        if (!management.importRuntimeSkill)
          throw new Error('Runtime Skill import is unavailable.');
        options.signal?.throwIfAborted();
        published = await management.importRuntimeSkill(
          command.sessionId,
          {
            ...command.runtimeSnapshot,
            ...(command.extensionId
              ? { extensionId: command.extensionId }
              : {}),
          },
          { ...options, idempotencyKey: command.publishKey },
        );
      } else {
        if (!source || !management.importPackage)
          throw new ManagedExtensionInstallInputRequired('source');
        if (
          (await managedExtensionSourceDigest(source)) !==
          command.metadata.sourceDigest
        )
          throw new Error('The original package input has changed.');
        options.signal?.throwIfAborted();
        published = await management.importPackage(
          command.workspaceId,
          command.extensionId,
          command.metadata,
          source,
          { ...options, idempotencyKey: command.publishKey },
        );
      }
    }
    save({ pin: packagePin(published), stage: 'settings' });
  }
  if (command.stage === 'settings') {
    if (
      command.settingsKeys.length &&
      command.keepSettingsRevision === undefined
    ) {
      let saved = await lookup(() =>
        management.lookupPackageOperation!(
          command.workspaceId,
          'settings',
          command.settingsKey,
          options,
        ),
      );
      if (saved?.state !== 'settled') {
        if (
          !settings ||
          command.settingsKeys.some((key) => !Object.hasOwn(settings, key))
        )
          throw new ManagedExtensionInstallInputRequired('settings');
        options.signal?.throwIfAborted();
        saved = await management.saveSettings(
          command.workspaceId,
          command.pin!.extensionId,
          command.expectedSettingsRevision,
          Object.fromEntries(
            command.settingsKeys.map((key) => [key, settings[key]!]),
          ),
          { ...options, idempotencyKey: command.settingsKey },
        );
      }
      if (saved.state !== 'settled' || !safeInteger(saved.revision, 1))
        throw new Error('The settings operation has not settled.');
      save({ pin: { ...command.pin!, settingsRevision: saved.revision } });
    } else if (command.keepSettingsRevision !== undefined) {
      save({
        pin: {
          ...command.pin!,
          settingsRevision: command.keepSettingsRevision,
        },
      });
    }
    save({ stage: 'apply', applySubmitted: false });
  }
  const existing = await lookup(() =>
    management.lookupApplyOperation!(
      command.sessionId,
      command.applyKey,
      options,
    ),
  );
  options.signal?.throwIfAborted();
  if (existing?.operation) {
    const result = ['active', 'failed'].includes(existing.operation.state)
      ? existing
      : await management.resume(
          command.sessionId,
          existing.operation.operationId,
          false,
          options,
        );
    if (result.operation && !isManagedExtensionConfigurationPending(result))
      save({ applySubmitted: false });
    return result;
  }
  const pins = command.extensions.filter(
    (pin) => pin.extensionId !== command.pin!.extensionId,
  );
  if (pins.length >= 32)
    throw new Error('The Session package limit has been reached.');
  const extensions = [...pins, command.pin!];
  const selection = {
    expectedConfigRevision: command.expectedConfigRevision,
    extensions,
  };
  // 【補足】送信前に applySubmitted=true を保存しておく。応答を受け取る前にタブが閉じても、
  // 再開時に「結果不明の送信あり」と判断できるようにするため。
  save({ applySubmitted: true });
  try {
    const result = await management.apply(command.sessionId, selection, {
      ...options,
      idempotencyKey: command.applyKey,
    });
    if (result.operation && !isManagedExtensionConfigurationPending(result))
      save({ applySubmitted: false });
    return result;
  } catch (cause) {
    if (isManagedExtensionApplyRejected(cause)) save({ applySubmitted: false });
    throw cause;
  }
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の拡張機能コマンド（カスタムコマンド展開時の前処理として
// read_file やシェルコマンドを実行する操作）を、コントロールプレーンから「1 回だけ」実行するための仕組み。
// - ManagedExtensionCommandRuntime: 操作 ID ごとに受領証（receipt）JSON をディスクに記録し、
//   execute / status / cancel を冪等に処理する。プロセスが落ちても二重実行しない（at-most-once）。
// - registerManagedExtensionCommandRoute(): POST /internal/managed-runtime/v3/extensions/commands を登録する。
// 呼び出し元: managed-context-worker.ts（ルート登録と new ManagedExtensionCommandRuntime）。
// 認可は core の OperationGrant（操作許可証）と ManagedOperationGrantGate で行う。
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Application } from 'express';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import {
  parseOperationGrant,
  type OperationGrant,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { ManagedOperationGrantGate } from '@qwen-code/qwen-code-core/managed-runtime/managed-operation-grant-gate.js';
import {
  authorizeManagedRuntime,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  nameManagedRuntimeIncarnation,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  ManagedMcpToolUnknownError,
  type ManagedToolReference,
  type ManagedToolResultPayload,
} from './managed-runtime-tool-executor.js';

export const MANAGED_EXTENSION_COMMAND_ROUTE = Object.freeze({
  key: 'extension-command',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions/commands',
});

// 【補足】コントロールプレーンから届く操作。action は実行開始（execute）・状態照会（status）・取消（cancel）。
// toolName 'shell' は実際には run_shell_command ツールとして実行される。revision は拡張機能のリビジョン。
export interface ManagedExtensionCommand {
  readonly kind: 'extension-command';
  readonly operationId: string;
  readonly action: 'execute' | 'status' | 'cancel';
  readonly grant: OperationGrant;
  readonly toolName: 'read_file' | 'shell';
  readonly input: Record<string, unknown>;
  readonly revision: number;
  readonly extensionId: string;
}

// 【補足】呼び出し元へ返す状態。outcome_unknown は「受領証は running のまま実行中の記録がメモリに無い」
// = 以前のプロセスで開始されたが結果が不明、を表す（再実行はしない）。
interface View {
  readonly operationId: string;
  readonly state: 'running' | 'settled' | 'outcome_unknown';
  readonly result?: ManagedToolResultPayload;
}

// 【補足】ディスク上の受領証。fingerprint は操作内容のダイジェストで、同じ操作 ID に別内容が来たら衝突として拒否する。
interface Receipt {
  readonly operationId: string;
  readonly fingerprint: string;
  readonly state: 'running' | 'settled';
  readonly result?: ManagedToolResultPayload;
}

// 【補足】外部依存（テストで差し替え可能）。directory は受領証の保存先（絶対パス必須）、tenant/workspace は
// grant の検証用、prepareInput はツール入力の組み立て、execute / acknowledge / cancel はツール実行器
// （managed-runtime-tool-executor.ts）側の実行・ジャーナル解放・取消。
export interface ManagedExtensionCommandDependencies {
  readonly directory: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: string;
  readonly prepareInput: (
    runtimeSessionId: string,
    operation: ManagedExtensionCommand,
  ) => Promise<Record<string, unknown>>;
  readonly execute: (
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
  ) => Promise<ManagedToolResultPayload>;
  readonly acknowledge: (reference: ManagedToolReference) => void;
  readonly cancel: (reference: ManagedToolReference) => unknown;
}

/** An intent surviving its process is unknown. It can never dispatch twice. （プロセスより長く生き残った意図（実行中の記録）は「結果不明」として扱う。二度ディスパッチされることは決してない。） */
// 【補足】locks は操作キーごとの Promise チェーンで、同一操作への要求を直列化する（Java の
// キー単位 synchronized に相当）。running は現在のプロセスで実行中の操作と、その中断用 AbortController。
export class ManagedExtensionCommandRuntime {
  private readonly gates = new ManagedOperationGrantGate();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly running = new Map<
    string,
    {
      reference: ManagedToolReference;
      controller: AbortController;
      done: Promise<void>;
    }
  >();

  constructor(
    private readonly dependencies: ManagedExtensionCommandDependencies,
  ) {
    if (!path.isAbsolute(dependencies.directory))
      throw new Error('Invalid command receipt directory.');
  }

  // 【補足】操作を検証し、キー（セッションキー + 操作 ID のダイジェスト）単位で直前の処理の完了を待ってから
  // controlLocked() を実行する。前の処理が失敗しても catch で握りつぶして次に進む。終わったら、自分が
  // チェーンの末尾のままならロックを削除する（後続が来ていれば残す）。
  async control(runtimeSessionId: string, value: unknown): Promise<View> {
    const operation = this.parse(runtimeSessionId, value);
    const key = digest([operation.grant.sessionKey, operation.operationId]);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => this.controlLocked(key, runtimeSessionId, operation));
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }

  // 【補足】ロック取得後の本体。判定順:
  //   1. 受領証があるのに操作 ID や fingerprint が違えば衝突として例外
  //   2. 受領証が settled（完了）なら保存済みの結果を返す
  //   3. cancel: 実行中なら中断し（ツール実行まで進んでいれば dependencies.cancel も呼ぶ）、状態を返す
  //   4. 受領証が running のまま、または status: 実行中なら running、そうでなければ outcome_unknown
  //      （再起動前に開始された操作は二重実行を避けるため再ディスパッチしない）
  //   5. 新規 execute: 先に running の受領証をアトミックに書いてから、バックグラウンドで実行を開始し、
  //      即座に running を返す（結果は後続の status 要求で取得する）
  private async controlLocked(
    key: string,
    runtimeSessionId: string,
    operation: ManagedExtensionCommand,
  ): Promise<View> {
    const filename = path.join(this.dependencies.directory, `${key}.json`);
    const fingerprint = digest({
      runtimeSessionId,
      harnessSessionId: operation.grant.sessionKey.sessionId,
      operationId: operation.operationId,
      toolName: operation.toolName,
      input: operation.input,
      revision: operation.revision,
      extensionId: operation.extensionId,
    });
    const stored = await this.read(filename);
    if (
      stored &&
      (stored.operationId !== operation.operationId ||
        stored.fingerprint !== fingerprint)
    )
      throw new Error('Original extension command identity conflicts.');
    if (stored?.state === 'settled')
      return {
        operationId: operation.operationId,
        state: 'settled',
        result: stored.result!,
      };
    const active = this.running.get(key);
    if (operation.action === 'cancel') {
      if (active) {
        active.controller.abort();
        if (active.reference.argsDigest)
          await this.dependencies.cancel(active.reference);
      }
      return {
        operationId: operation.operationId,
        state: active ? 'running' : 'outcome_unknown',
      };
    }
    if (stored || operation.action === 'status')
      return {
        operationId: operation.operationId,
        state: active ? 'running' : 'outcome_unknown',
      };
    await fs.mkdir(this.dependencies.directory, {
      recursive: true,
      mode: 0o700,
    });
    await atomicWriteJSON(
      filename,
      { operationId: operation.operationId, fingerprint, state: 'running' },
      { mode: 0o600, forceMode: true, noFollow: true },
    );
    const reference = {
      sessionId: runtimeSessionId,
      promptId: `extension-command:${operation.operationId}`,
      callId: operation.operationId,
      argsDigest: '',
    };
    // 【補足】バックグラウンド処理: 入力を準備 → 中断されていなければ入力のダイジェストを argsDigest に設定し
    // started を立ててツールを実行 → 結果（48KiB 超ならエラー結果に置換）を settled として記録 → acknowledge。
    // started 前（入力準備中）の失敗は not_started として記録する。started 後の失敗や MCP ツール不明の場合は
    // 何も記録せず、受領証は running のまま残る（= 次回以降 outcome_unknown として報告される）。
    const controller = new AbortController();
    const work = Promise.resolve()
      .then(async () => {
        let started = false;
        try {
          const input = await this.dependencies.prepareInput(
            runtimeSessionId,
            operation,
          );
          controller.signal.throwIfAborted();
          reference.argsDigest = createHash('sha256')
            .update(JSON.stringify(input))
            .digest('hex');
          started = true;
          const result = await this.dependencies.execute(
            reference,
            operation.toolName === 'shell' ? 'run_shell_command' : 'read_file',
            input,
          );
          // Command expansion has the same bounded inline result contract as its persisted resource.
          // コマンド展開の結果も、永続化されるリソースと同じ「インラインで返せるサイズの上限」という契約に従う。
          const bounded: ManagedToolResultPayload =
            Buffer.byteLength(JSON.stringify(result)) <= 48 * 1024
              ? result
              : {
                  executionStatus: 'error',
                  responseParts: [
                    {
                      text: 'Command preprocessing output exceeds the inline limit.',
                    },
                  ],
                };
          await atomicWriteJSON(
            filename,
            {
              operationId: operation.operationId,
              fingerprint,
              state: 'settled',
              result: bounded,
            },
            { mode: 0o600, forceMode: true, noFollow: true },
          );
          // The durable receipt now owns the outcome, so the native journal
          // entry can be released before Runtime retirement checks it.
          // 結果は永続化された受領証が保持するようになったので、ランタイム退役時の確認より前に
          // ネイティブジャーナル（ツール実行器側の実行記録）のエントリを解放してよい。
          this.dependencies.acknowledge(reference);
        } catch (error) {
          if (started || error instanceof ManagedMcpToolUnknownError) return;
          await atomicWriteJSON(
            filename,
            {
              operationId: operation.operationId,
              fingerprint,
              state: 'settled',
              result: {
                executionStatus: 'not_started',
                responseParts: [
                  { text: 'Extension command admission failed.' },
                ],
              },
            },
            { mode: 0o600, forceMode: true, noFollow: true },
          );
          // No acknowledge here: reaching this branch means prepareInput threw
          // before execute ran (started is false), so no native journal entry
          // exists for this reference and there is nothing to release.
          // ここでは acknowledge しない。この分岐に来るのは execute の実行前に prepareInput が例外を投げた
          // 場合（started が false）なので、この参照に対するネイティブジャーナルのエントリは存在せず、
          // 解放するものが無い。
        }
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, { reference, controller, done: work });
    void work.catch(() => undefined);
    return { operationId: operation.operationId, state: 'running' };
  }

  // 【補足】操作の厳格な検証: キー集合の完全一致、operationId が command-step-<64桁hex>、extensionId が
  // ext_<UUID 形式>、revision が 1 以上の整数など。続けて grant（操作許可証）を解析し、ドメインが
  // tool_stage で、操作 ID・所有者（ランタイムセッション）・テナント・ワークスペース・世代が一致するか確認。
  // 最後に grant をゲートに登録し、現在時刻でこの action が許可されるか（期限切れ等でないか）を確かめる。
  private parse(
    runtimeSessionId: string,
    value: unknown,
  ): ManagedExtensionCommand {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid command control.');
    const op = value as Record<string, unknown>;
    if (
      Object.keys(op).sort().join(',') !==
        'action,extensionId,grant,input,kind,operationId,revision,toolName' ||
      op['kind'] !== 'extension-command' ||
      !['execute', 'status', 'cancel'].includes(String(op['action'])) ||
      typeof op['operationId'] !== 'string' ||
      !/^command-step-[a-f0-9]{64}$/u.test(op['operationId']) ||
      !['read_file', 'shell'].includes(String(op['toolName'])) ||
      !op['input'] ||
      typeof op['input'] !== 'object' ||
      Array.isArray(op['input']) ||
      !Number.isSafeInteger(op['revision']) ||
      Number(op['revision']) < 1 ||
      typeof op['extensionId'] !== 'string' ||
      !/^ext_[a-f0-9-]{36}$/u.test(op['extensionId'])
    )
      throw new Error('Invalid command control.');
    const grant = parseOperationGrant(op['grant']);
    if (
      grant.domain !== 'tool_stage' ||
      grant.operationId !== op['operationId'] ||
      grant.ownerId !== runtimeSessionId ||
      grant.sessionKey.tenantId !== this.dependencies.tenantId ||
      grant.sessionKey.workspaceId !== this.dependencies.workspaceId ||
      grant.workspaceGeneration !== this.dependencies.workspaceGeneration
    )
      throw new Error('Command owner conflicts.');
    this.gates.install(grant);
    if (
      !this.gates.admits(
        grant.sessionKey,
        grant.operationId,
        String(op['action']),
        Date.now(),
      )
    )
      throw new Error('Command grant does not admit this action.');
    return { ...op, grant } as unknown as ManagedExtensionCommand;
  }

  // 【補足】受領証を読む。存在しなければ undefined。通常ファイルでない（シンボリックリンク等）、64KiB 超、
  // 形式不正なら例外を投げる（ENOENT 以外のエラーはそのまま伝播）。
  private async read(filename: string): Promise<Receipt | undefined> {
    try {
      const stat = await fs.lstat(filename);
      if (!stat.isFile() || stat.size > 64 * 1024)
        throw new Error('Invalid command receipt.');
      const value = JSON.parse(await fs.readFile(filename, 'utf8')) as Receipt;
      if (
        !['running', 'settled'].includes(value.state) ||
        typeof value.fingerprint !== 'string' ||
        (value.state === 'settled' &&
          (!value.result || !Array.isArray(value.result.responseParts)))
      )
        throw new Error('Invalid command receipt.');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}

// 【補足】コマンド操作ルートを登録する。no-store → Bearer 認証 → インカネーション名の付与 → JSON（64KiB 上限）の後、
// 本文が { protocolVersion: 1, runtimeSessionId, operation } であることを確認して runtime.control() に渡す。
// どんな失敗も詳細を出さず 409 managed_extension_command_refused を返す。
export function registerManagedExtensionCommandRoute(
  app: Application,
  identity: ManagedRuntimeRequestIdentity & { runtimeIncarnation: string },
  runtime: ManagedExtensionCommandRuntime,
): void {
  app.post(
    MANAGED_EXTENSION_COMMAND_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    nameManagedRuntimeIncarnation(identity),
    managedRuntimeJsonBody(64 * 1024),
    async (req, res) => {
      try {
        const body = req.body as Record<string, unknown>;
        if (
          !body ||
          Object.keys(body).sort().join(',') !==
            'operation,protocolVersion,runtimeSessionId' ||
          body['protocolVersion'] !== 1 ||
          typeof body['runtimeSessionId'] !== 'string'
        )
          throw new Error('Invalid command envelope.');
        const result = await runtime.control(
          body['runtimeSessionId'],
          body['operation'],
        );
        res.json({
          protocolVersion: 1,
          runtimeSessionId: body['runtimeSessionId'],
          result,
        });
      } catch {
        res.status(409).json({ code: 'managed_extension_command_refused' });
      }
    },
  );
}

// 【補足】値を正規化（オブジェクトのキーを再帰的にソート）してから JSON 化し、SHA-256 の 16 進を返す。
// キー順序が違うだけの同じ内容が同じダイジェストになるようにするため。
function digest(value: unknown): string {
  const canonical = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, canonical(child)]),
          )
        : item;
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}

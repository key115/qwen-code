/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import { logger } from '../utils/logger.js';
import type * as vscode from 'vscode';
import type { ChatMessage } from './qwenAgentManager.js';

// 【補足】このファイルの役割: VS Code 拡張のチャット画面（Webview）の会話履歴を、拡張機能専用の
// グローバルストレージ（context.globalStorageUri 配下の conversations/ ディレクトリ）に
// 1 会話 = 1 JSON ファイルとして保存・読み込みする。
// 主な利用元: webview/providers/WebViewProvider.ts（new ConversationStore(context) で生成）と
// webview/providers/MessageHandler.ts。
// 設計上のポイント:
// - すべての操作を static な Promise チェーン（pending）に直列化し、同時書き込みによる破損を防ぐ
// - メッセージが 0 件の新規会話は「下書き（draft）」としてメモリにだけ置き、空ファイルを作らない
// - 以前は globalState（VS Code のキー値ストア）に全会話を入れていたため、初回アクセス時にファイルへ移行（migrate）する
// - ファイル名は会話 ID の SHA-256 ハッシュにして、ID にパス文字（/ や ..）が含まれても安全にしている

// 【補足】1 つの会話の保存形式。createdAt / updatedAt は Date.now() のミリ秒値。
export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export class ConversationStore {
  // Providers in the same extension host can update the same conversation.
  // 同じ拡張ホスト内の複数のプロバイダー（例: サイドバーとエディタタブのチャット画面）が
  // 同じ会話を更新しうるため、直列化用の Promise チェーンをインスタンス間で共有する（static）。
  // 【補足】Java で言えばクラス全体で共有するロックに相当する。Node.js はシングルスレッドだが、
  // await の合間に別の処理が割り込むため、読み→変更→書きの途中で他の更新が混ざるのを防ぐ必要がある。
  private static pending: Promise<void> = Promise.resolve();
  // 【補足】現在表示中の会話 ID。永続化はされず、拡張機能の再起動でリセットされる。
  private currentConversationId: string | null = null;
  // 【補足】まだメッセージがない新規会話（ファイル未作成）。最初のメッセージが入るとファイルに書かれ、null に戻る。
  private draft: Conversation | null = null;
  private readonly directory: string;

  // 【補足】`private readonly context` は TypeScript の「パラメータプロパティ」構文。
  // 引数宣言だけで同名のフィールド定義と代入を兼ねる（Java のようにフィールドを別途書く必要がない）。
  constructor(private readonly context: vscode.ExtensionContext) {
    this.directory = path.join(
      context.globalStorageUri.fsPath,
      'conversations',
    );
  }

  // 【補足】すべての公開操作はこの run() を通る。仕組み:
  // 1. 直前の操作（pending）が終わってから、移行処理 migrate() → 本来の operation() を実行する
  // 2. pending を「今回の操作の完了（成功でも失敗でも undefined に変換）」に置き換える
  //    → 1 つの操作が失敗してもチェーンが止まらず、次の操作は実行される
  // 3. 呼び出し元には成功/失敗をそのまま伝えるため、変換前の result を返す
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = ConversationStore.pending.then(async () => {
      await this.migrate();
      return operation();
    });
    ConversationStore.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // 【補足】会話 ID → 保存先ファイルパス。ID を SHA-256 の 16 進文字列に変換してファイル名にする。
  private filePath(id: string): string {
    return path.join(
      this.directory,
      `${createHash('sha256').update(id).digest('hex')}.json`,
    );
  }

  // 【補足】旧形式（globalState の 'conversations' キーに配列で保存）からファイル形式への一回限りの移行。
  // overwrite=false で書くため、既にファイルがある会話は上書きしない。移行後は旧キーを削除するので、
  // 2 回目以降の呼び出しは即 return する（run() のたびに呼ばれても安価）。
  private async migrate(): Promise<void> {
    const legacy =
      this.context.globalState.get<Conversation[]>('conversations');
    if (!legacy) return;
    for (const conversation of legacy) {
      await this.writeConversation(conversation, false);
    }
    await this.context.globalState.update('conversations', undefined);
  }

  // 【補足】会話を 1 件読む。下書き（draft）が対象ならメモリから返す。
  // structuredClone で深いコピーを返すのは、呼び出し側が配列を書き換えても draft 本体を汚さないため。
  // ファイルがなければ（ENOENT）null、それ以外の I/O エラーは呼び出し元へ投げる。
  private async readConversation(id: string): Promise<Conversation | null> {
    if (this.draft?.id === id) return structuredClone(this.draft);
    try {
      return JSON.parse(await fs.readFile(this.filePath(id), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  // 【補足】会話をファイルに書く。戻り値は「実際に書き込んだか」。
  // - overwrite=true（通常の保存）: atomicWriteFile で一時ファイル→リネームの原子的書き込みを行う。
  //   途中でクラッシュしても中途半端な JSON が残らない。mode 0o600 は所有者のみ読み書き可、
  //   noFollow はシンボリックリンク経由で別の場所へ書かされる攻撃を防ぐ。
  // - overwrite=false（移行・ID 変更時）: 既存ファイルがあれば書かずに false を返す。
  //   一時ファイルを書いてから fs.link（ハードリンク）で本来の名前に「公開」する。link は宛先が
  //   既にあれば EEXIST で失敗するので、「存在しなければ作る」をレースなしで実現できる。
  private async writeConversation(
    conversation: Conversation,
    overwrite = true,
  ): Promise<boolean> {
    await fs.mkdir(this.directory, { recursive: true });
    const destination = this.filePath(conversation.id);
    if (overwrite) {
      await atomicWriteFile(destination, JSON.stringify(conversation), {
        mode: 0o600,
        noFollow: true,
      });
      return true;
    }
    const existing = await this.readConversation(conversation.id);
    if (existing) {
      if (existing.id !== conversation.id) {
        throw new Error('Conversation storage ID mismatch');
      }
      return false;
    }
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(conversation), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      // Publish a complete record without clobbering a concurrent migration.
      // 書き終えた完全なレコードを公開する。同時に走っている移行処理の結果を上書き（破壊）しないようにする。
      // 【補足】EEXIST なら既存ファイルを読み、同じ ID であれば「既に保存済み」として false を返す。
      // ID が違う場合はハッシュ衝突など想定外の状態なのでエラーにする。一時ファイルは finally で必ず削除する。
      try {
        await fs.link(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          const existing: Conversation = JSON.parse(
            await fs.readFile(destination, 'utf8'),
          );
          if (existing.id !== conversation.id) {
            throw new Error('Conversation storage ID mismatch');
          }
          return false;
        }
        throw error;
      }
      return true;
    } finally {
      await this.removeObsoleteFile(temporary);
    }
  }

  // 【補足】不要になったファイルを削除する。失敗しても警告ログだけで処理は続ける（後片付けなので致命的ではない）。
  private async removeObsoleteFile(file: string): Promise<void> {
    await fs.rm(file, { force: true }).catch((error: unknown) => {
      logger.warn('[ConversationStore] Failed to remove obsolete file:', error);
    });
  }

  // 【補足】保存の共通処理。下書き中でメッセージがまだ 0 件なら、ファイルを作らずメモリ上の draft だけ更新する。
  // メッセージが入ったらファイルへ書き、draft を解除する（以後はファイルが正）。
  private async saveConversation(conversation: Conversation): Promise<void> {
    if (this.draft?.id === conversation.id && !conversation.messages.length) {
      this.draft = structuredClone(conversation);
      return;
    }
    await this.writeConversation(conversation);
    if (this.draft?.id === conversation.id) this.draft = null;
  }

  // 【補足】新しい会話を作り、現在の会話に設定する。この時点ではファイルを作らず draft として保持する。
  // ID は "conv_<時刻>_<ランダム 9 文字>" 形式。後で CLI のセッション ID に付け替えられることがある
  // （renameConversationId を参照）。
  async createConversation(title: string = 'New Chat'): Promise<Conversation> {
    return this.run(async () => {
      const conversation: Conversation = {
        id: `conv_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        title,
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.draft = conversation;
      this.currentConversationId = conversation.id;
      return structuredClone(conversation);
    });
  }

  // 【補足】保存済みの全会話（ディレクトリ内の *.json）と、あれば draft を返す。順序は保証しない
  // （ファイル名がハッシュなので readdir の順）。ディレクトリ未作成なら空配列。
  async getAllConversations(): Promise<Conversation[]> {
    return this.run(async () => {
      let files: string[];
      try {
        files = await fs.readdir(this.directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        files = [];
      }
      const conversations: Conversation[] = [];
      for (const file of files.filter((name) => name.endsWith('.json'))) {
        conversations.push(
          JSON.parse(
            await fs.readFile(path.join(this.directory, file), 'utf8'),
          ),
        );
      }
      if (this.draft) conversations.push(structuredClone(this.draft));
      return conversations;
    });
  }

  async getConversation(id: string): Promise<Conversation | null> {
    return this.run(() => this.readConversation(id));
  }

  // 【補足】会話の末尾にメッセージを 1 件追加して保存する。会話が見つからなければ何もしない。
  async addMessage(
    conversationId: string,
    message: ChatMessage,
  ): Promise<void> {
    return this.run(async () => {
      const conversation = await this.readConversation(conversationId);
      if (conversation) {
        conversation.messages.push(message);
        conversation.updatedAt = Date.now();
        await this.saveConversation(conversation);
      }
    });
  }

  // 【補足】会話のメッセージ一覧を丸ごと置き換える（各メッセージは浅いコピー）。見つからなければ false。
  async replaceMessages(
    conversationId: string,
    messages: ChatMessage[],
  ): Promise<boolean> {
    return this.run(async () => {
      const conversation = await this.readConversation(conversationId);
      if (!conversation) {
        logger.warn(
          '[ConversationStore] replaceMessages: conversation not found:',
          conversationId,
        );
        return false;
      }
      conversation.messages = messages.map((message) => ({ ...message }));
      conversation.updatedAt = Date.now();
      await this.saveConversation(conversation);
      return true;
    });
  }

  // 【補足】会話の ID を付け替える。最初のメッセージ送信後、拡張側で仮に作った ID を CLI（ACP）が
  // 割り当てた本当のセッション ID に置き換えるために使われる
  // （webview/handlers/SessionMessageHandler.ts から呼ばれる）。
  // 手順: 1) 元の会話を読む 2) 移動先 ID が既に存在すれば中止 3) 新 ID で書き込み（存在しない場合のみ）
  // 4) 旧ファイルを削除 5) 現在の会話 ID も追従させる。draft の場合はメモリ上で付け替えるだけ。
  async renameConversationId(
    fromConversationId: string,
    toConversationId: string,
  ): Promise<boolean> {
    return this.run(async () => {
      if (fromConversationId === toConversationId) return true;
      const source = await this.readConversation(fromConversationId);
      if (!source) {
        logger.warn(
          '[ConversationStore] renameConversationId: source conversation not found:',
          fromConversationId,
        );
        return false;
      }
      if (await this.readConversation(toConversationId)) {
        logger.warn(
          '[ConversationStore] renameConversationId: target conversation already exists:',
          toConversationId,
        );
        return false;
      }
      const renamed = {
        ...source,
        id: toConversationId,
        updatedAt: Date.now(),
      };
      if (this.draft?.id === fromConversationId) {
        this.draft = renamed;
      } else {
        if (!(await this.writeConversation(renamed, false))) return false;
        await this.removeObsoleteFile(this.filePath(fromConversationId));
      }
      if (this.currentConversationId === fromConversationId) {
        this.currentConversationId = toConversationId;
      }
      return true;
    });
  }

  // 【補足】会話を丸ごと保存（なければ作成、あれば上書き = upsert）し、現在の会話にする。
  async upsertConversation(conversation: Conversation): Promise<void> {
    return this.run(async () => {
      await this.saveConversation(conversation);
      this.currentConversationId = conversation.id;
    });
  }

  // 【補足】指定した「ユーザー発言の順番（0 始まり）」より前だけを残し、そのユーザー発言以降を削除する。
  // 例: messages = [user0, asst, user1, asst, user2]、targetTurnIndex=1 → [user0, asst] になる。
  // チャット画面で過去の発言を編集して再送信する機能で使われる（SessionMessageHandler.ts から呼ばれる）。
  async truncateFromUserTurn(
    conversationId: string,
    targetTurnIndex: number,
  ): Promise<boolean> {
    return this.run(async () => {
      const conversation = await this.readConversation(conversationId);
      if (!conversation) {
        logger.warn(
          '[ConversationStore] truncateFromUserTurn: conversation not found:',
          conversationId,
        );
        return false;
      }
      let userTurnIndex = 0;
      let truncateAt = -1;
      for (let i = 0; i < conversation.messages.length; i++) {
        if (conversation.messages[i]?.role !== 'user') {
          continue;
        }
        if (userTurnIndex === targetTurnIndex) {
          truncateAt = i;
          break;
        }
        userTurnIndex += 1;
      }
      if (truncateAt < 0) {
        logger.warn(
          '[ConversationStore] truncateFromUserTurn: target turn not found:',
          targetTurnIndex,
        );
        return false;
      }
      conversation.messages = conversation.messages.slice(0, truncateAt);
      conversation.updatedAt = Date.now();
      await this.saveConversation(conversation);
      return true;
    });
  }

  // 【補足】会話ファイルを削除し、draft や現在の会話 ID がそれを指していればクリアする。
  async deleteConversation(id: string): Promise<void> {
    return this.run(async () => {
      await fs.rm(this.filePath(id), { force: true });
      if (this.draft?.id === id) this.draft = null;
      if (this.currentConversationId === id) this.currentConversationId = null;
    });
  }

  getCurrentConversationId(): string | null {
    return this.currentConversationId;
  }

  setCurrentConversationId(id: string): void {
    this.currentConversationId = id;
  }
}

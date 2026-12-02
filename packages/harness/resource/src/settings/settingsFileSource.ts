/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createFileWatcher } from '../file-watcher/fileWatcher.js';
import type {
  FileChangeEvent,
  FileWatcher,
} from '../file-watcher/types.js';
import {
  mutateSettingsFile,
  type SettingsFileMutation,
  type SettingsMutationOptions,
  type SettingsWriteResult,
} from './settingsPersistence.js';
import {
  registerSettingsWriteObserver,
  type SettingsWriteObserver,
} from './settingsWriteEvents.js';

export interface SettingsFileChangeEvent extends FileChangeEvent {
  /** Present for a successful settings file mutation. */
  // 設定ファイルの変更に成功した場合に設定される。
  writeId?: string;
}

interface SettingsSubscription {
  listener: (event: SettingsFileChangeEvent) => void;
}

const sources = new Set<WeakRef<SettingsFileSource>>();

function sameFile(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

export function invalidateSettingsFileSources(filePath?: string): void {
  const target = filePath === undefined ? undefined : resolve(filePath);
  for (const reference of sources) {
    const source = reference.deref();
    if (!source) sources.delete(reference);
    else if (target === undefined || sameFile(source.path, target)) {
      source.invalidate();
    }
  }
}

/** Read a settings file exactly once; missing files are empty sources. */
// 設定ファイルを一度だけ読む。存在しないファイルは空の読み込み元として扱う。
export function readSettingsFileText(filePath: string): string | undefined {
  return fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf-8')
    : undefined;
}

/** Raw file source; SettingsService and host sessions own interpretation/merging. */
// ファイルの生の読み込み元。内容の解釈とマージは SettingsService とホストのセッションが担う。
export class SettingsFileSource implements SettingsWriteObserver {
  readonly path: string;
  private cached?: { text: string | undefined; expiresAt: number };

  constructor(filePath: string) {
    this.path = resolve(filePath);
    for (const reference of sources) {
      if (!reference.deref()) sources.delete(reference);
    }
    sources.add(new WeakRef(this));
    registerSettingsWriteObserver(this);
  }

  read(): string | undefined {
    const now = Date.now();
    if (this.cached && now < this.cached.expiresAt) return this.cached.text;
    const text = readSettingsFileText(this.path);
    this.cached = { text, expiresAt: now + 10_000 };
    return text;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  mutate(
    mutation: SettingsFileMutation,
    options?: SettingsMutationOptions,
  ): SettingsWriteResult {
    const result = mutateSettingsFile(this.path, mutation, options);
    this.setRawJson(fs.existsSync(this.path) ? result.rawJson : undefined);
    return result;
  }

  setRawJson(text: string | undefined): void {
    this.cached = { text, expiresAt: Date.now() + 10_000 };
  }

  onSettingsFileWritten(filePath: string, rawJson: string | undefined): void {
    if (sameFile(this.path, resolve(filePath))) this.setRawJson(rawJson);
  }

  onSettingsFileInvalidated(filePath: string): void {
    if (sameFile(this.path, resolve(filePath))) this.invalidate();
  }
}

/** Process-scoped user source; kept as a distinct type for its fixed root. */
// プロセス単位のユーザー設定の読み込み元。ルートが固定されるため、独立した型にする。
export class UserSettingsSource extends SettingsFileSource {}

export function invalidateUserSettingsSources(filePath?: string): void {
  const target = filePath === undefined ? undefined : resolve(filePath);
  for (const reference of sources) {
    const source = reference.deref();
    if (!source) sources.delete(reference);
    else if (
      source instanceof UserSettingsSource &&
      (target === undefined || sameFile(source.path, target))
    ) {
      source.invalidate();
    }
  }
}

/** Process user source and project sources have separate ownership. */
// プロセスのユーザー設定とプロジェクト設定の読み込み元は、所有者が異なる。
export class SettingsSourceStore implements SettingsWriteObserver {
  private user?: UserSettingsSource;
  private readonly projects = new Map<
    string,
    { project: SettingsFileSource; local: SettingsFileSource }
  >();
  private watcher?: FileWatcher;
  private watcherStart?: Promise<void>;
  private reportedNoopWatcher = false;
  private readonly watchers = new Map<
    string,
    {
      listeners: Set<SettingsSubscription>;
      unwatch: () => void;
      cancelDeletion: () => void;
    }
  >();
  private readonly pendingStops = new Set<Promise<void>>();
  private readonly unregisterWriteObserver =
    registerSettingsWriteObserver(this);
  private readonly pendingWrittenTexts = new Map<
    string,
    { text: string; expiresAt: number }
  >();
  private disposed = false;
  private disposeRequested = false;

  /** Let the host report a degraded watch once, using its own logger. */
  // 監視を通常どおり使えなくなった場合は、ホスト自身のロガーで 1 度だけ知らせる。
  takeWatchUnavailableWarning(): boolean {
    if (!this.watcher?.isNoop || this.reportedNoopWatcher) return false;
    this.reportedNoopWatcher = true;
    return true;
  }

  onSettingsFileWritten(
    filePath: string,
    rawJson: string | undefined,
    changed: boolean,
    writeId?: string,
  ): void {
    if (this.disposed) return;
    const writtenPath = resolve(filePath);
    for (const source of this.sourcesForPath(writtenPath)) {
      source.setRawJson(rawJson);
    }
    if (!changed || rawJson === undefined) return;
    const watchedPaths = [...this.watchers.keys()].filter((watchedPath) =>
      sameFile(watchedPath, writtenPath),
    );
    for (const watchedPath of watchedPaths) {
      this.pendingWrittenTexts.set(watchedPath, {
        text: rawJson,
        expiresAt: Date.now() + 5000,
      });
      queueMicrotask(() => {
        const registration = this.watchers.get(watchedPath);
        if (this.disposed) return;
        for (const subscription of registration?.listeners ?? []) {
          try {
            subscription.listener({
              path: watchedPath,
              operation: 'change',
              writeId,
            });
          } catch {
            // One session cannot prevent another from receiving the change.
            // あるセッションの失敗で、別のセッションへの変更通知を妨げない。
          }
        }
      });
    }
  }

  onSettingsFileInvalidated(filePath: string): void {
    if (!this.disposed) this.invalidateFile(resolve(filePath));
  }

  getUser(filePath: string): UserSettingsSource {
    this.assertAcceptingAccess();
    const resolved = resolve(filePath);
    if (this.user && this.user.path !== resolved)
      throw new Error('User settings root is already fixed for this process');
    return (this.user ??= new UserSettingsSource(resolved));
  }

  /** Return the bound process user source without fixing a root. */
  // 新たなルートを確定せず、すでにプロセスに関連付けられたユーザー設定の読み込み元を返す。
  peekUser(): UserSettingsSource | undefined {
    this.assertAcceptingAccess();
    return this.user;
  }

  /** Read-only peek: return the user source only if already bound to this path; never bind. */
  // 関連付けを変更しない参照専用の処理。このパスにすでに結び付いている場合だけ、ユーザー設定の読み込み元を返す。
  tryGetUser(filePath: string): UserSettingsSource | undefined {
    this.assertAcceptingAccess();
    const resolved = resolve(filePath);
    return this.user && this.user.path === resolved ? this.user : undefined;
  }

  getProject(
    projectPath: string,
    localPath: string,
  ): { project: SettingsFileSource; local: SettingsFileSource } {
    this.assertAcceptingAccess();
    const key = JSON.stringify([resolve(projectPath), resolve(localPath)]);
    let sources = this.projects.get(key);
    if (!sources) {
      sources = {
        project: new SettingsFileSource(projectPath),
        local: new SettingsFileSource(localPath),
      };
      this.projects.set(key, sources);
    }
    return sources;
  }

  invalidateAll(): void {
    this.user?.invalidate();
    for (const { project, local } of this.projects.values()) {
      project.invalidate();
      local.invalidate();
    }
  }

  /** Watch every target. FileWatcher anchors missing paths at an existing parent. */
  // すべての対象を監視する。パスが存在しない場合は、FileWatcher が既存の親に監視起点を置く。
  async watchFiles(
    filePaths: readonly string[],
    listener: (event: SettingsFileChangeEvent) => void,
  ): Promise<() => void> {
    const paths = [...new Set(filePaths.map((filePath) => resolve(filePath)))];
    const results = await Promise.allSettled(
      paths.map((filePath) => this.watchFile(filePath, listener)),
    );
    const stops = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') {
      for (const stop of stops) stop();
      throw failure.reason;
    }
    return () => {
      for (const stop of stops) stop();
    };
  }

  /** Share one physical watch per settings file while sessions handle hooks. */
  // 設定ファイルごとに物理的な監視を 1 つ共有し、フックの処理は各セッションが行う。
  async watchFile(
    filePath: string,
    listener: (event: SettingsFileChangeEvent) => void,
  ): Promise<() => void> {
    this.assertAcceptingAccess();
    const key = resolve(filePath);
    let registration = this.watchers.get(key);
    if (!registration) {
      const watcher = (this.watcher ??= createFileWatcher());
      const listeners = new Set<SettingsSubscription>();
      let deletionTimer: ReturnType<typeof setTimeout> | undefined;
      let creationPoll: ReturnType<typeof setInterval> | undefined;
      let polledCreationText: string | undefined;
      let hasPolledSnapshot = false;
      const stopCreationPoll = () => {
        if (!creationPoll) return;
        clearInterval(creationPoll);
        creationPoll = undefined;
      };
      const deliver = (event: FileChangeEvent) => {
        this.invalidateFile(key);
        // Refresh the shared raw snapshot before notifying sessions.
        // セッションに通知する前に、共有している生のスナップショットを更新する。
        const sources = this.sourcesForPath(key);
        for (const source of sources) {
          try {
            source.read();
          } catch {
            source.invalidate();
          }
        }
        const pendingWrite = this.pendingWrittenTexts.get(key);
        if (pendingWrite !== undefined) {
          let currentText: string | undefined;
          try {
            currentText = sources[0]?.read() ?? readSettingsFileText(key);
          } catch {
            // A failed read must not hide the file event from sessions.
            // 読み込みが失敗しても、ファイルイベントはセッションに伝える。
          }
          if (
            Date.now() <= pendingWrite.expiresAt &&
            currentText === pendingWrite.text
          ) {
            return;
          }
          this.pendingWrittenTexts.delete(key);
        }
        for (const subscription of [...listeners]) {
          try {
            subscription.listener({ ...event, path: key });
          } catch {
            // One session cannot prevent another from receiving the change.
            // あるセッションの失敗で、別のセッションへの変更通知を妨げない。
          }
        }
      };
      const dispatch = (event: FileChangeEvent) => {
        if (event.operation === 'unlink') {
          if (deletionTimer) clearTimeout(deletionTimer);
          deletionTimer = setTimeout(() => {
            deletionTimer = undefined;
            deliver(event);
          }, 1700);
          return;
        }
        if (deletionTimer) {
          clearTimeout(deletionTimer);
          deletionTimer = undefined;
        }
        deliver(event);
      };
      const handleFileEvent = (event: FileChangeEvent) => {
        if (
          creationPoll &&
          event.operation !== 'unlink' &&
          fs.existsSync(key)
        ) {
          stopCreationPoll();
        }
        if (hasPolledSnapshot) {
          let currentText: string | undefined;
          try {
            currentText = readSettingsFileText(key);
          } catch {
            // Continue with the event so the session can report the read error.
            // セッションが読み込みエラーを報告できるよう、そのままイベント処理を続ける。
          }
          const duplicateCreation = currentText === polledCreationText;
          hasPolledSnapshot = false;
          if (duplicateCreation) return;
        }
        dispatch(event);
      };
      const unwatchFile = watcher.watch(
        { path: key, logicalRoot: dirname(dirname(key)) },
        handleFileEvent,
      );
      // Creating a missing config directory and its file back-to-back can race
      // FileWatcher's fallback-anchor promotion. Poll only during that narrow
      // initial state until a physical event confirms that the file watch has
      // adopted the path. Stopping on the first polled read can lose an edit or
      // deletion while fallback-anchor promotion is still in flight.
      // 未作成の設定ディレクトリとそのファイルを続けて作ると、
      // FileWatcher が親から対象へ監視起点を移す処理と競合することがある。
      // この初期状態の間だけポーリングし、物理イベントによって監視が
      // パスを捉えたと確認できたら終了する。最初のポーリングで読めただけで
      // 終了すると、起点の移行中に起きた編集や削除を取りこぼす。
      const configDirectory = dirname(key);
      if (!fs.existsSync(configDirectory)) {
        creationPoll = setInterval(() => {
          let currentText: string | undefined;
          try {
            currentText = readSettingsFileText(key);
          } catch {
            // Wait for the next read or a physical event to report read errors.
            // 読み込みエラーの通知は、次の読み込みか物理イベントまで待つ。
            return;
          }
          if (currentText === polledCreationText) return;
          const existed = polledCreationText !== undefined;
          polledCreationText = currentText;
          hasPolledSnapshot = true;
          dispatch({
            path: key,
            operation: currentText === undefined ? 'unlink' : existed ? 'change' : 'add',
          });
        }, 250);
        creationPoll.unref?.();
      }
      registration = {
        listeners,
        unwatch: () => {
          unwatchFile();
          stopCreationPoll();
        },
        cancelDeletion: () => {
          if (deletionTimer) clearTimeout(deletionTimer);
        },
      };
      this.watchers.set(key, registration);
    }
    const subscription = { listener };
    registration.listeners.add(subscription);
    try {
      const watcher = this.watcher!;
      await (this.watcherStart ??= Promise.resolve().then(() =>
        watcher.start(),
      ));
      if (
        this.disposed ||
        this.watchers.get(key) !== registration ||
        !registration.listeners.has(subscription)
      ) {
        throw new Error('Settings source store was disposed while starting');
      }
    } catch (error) {
      this.removeListener(key, subscription);
      throw error;
    }
    return () => this.removeListener(key, subscription);
  }

  private invalidateFile(filePath: string): void {
    if (this.user && sameFile(this.user.path, filePath)) this.user.invalidate();
    for (const { project, local } of this.projects.values()) {
      if (sameFile(project.path, filePath)) project.invalidate();
      if (sameFile(local.path, filePath)) local.invalidate();
    }
  }

  private sourcesForPath(filePath: string): SettingsFileSource[] {
    const sources: SettingsFileSource[] = [];
    if (this.user && sameFile(this.user.path, filePath))
      sources.push(this.user);
    for (const { project, local } of this.projects.values()) {
      if (sameFile(project.path, filePath)) sources.push(project);
      if (sameFile(local.path, filePath)) sources.push(local);
    }
    return sources;
  }

  private assertAcceptingAccess(): void {
    if (this.disposed || this.disposeRequested) {
      throw new Error('Settings source store is disposing or disposed');
    }
  }

  private removeListener(
    key: string,
    subscription: SettingsSubscription,
  ): void {
    const registration = this.watchers.get(key);
    if (!registration) return;
    registration.listeners.delete(subscription);
    if (registration.listeners.size > 0) return;
    registration.cancelDeletion();
    registration.unwatch();
    this.watchers.delete(key);
    if (this.watchers.size > 0 || !this.watcher) return;
    const watcher = this.watcher;
    this.watcher = undefined;
    this.watcherStart = undefined;
    const stopping = watcher.stop();
    this.pendingStops.add(stopping);
    void stopping
      .finally(() => this.pendingStops.delete(stopping))
      .catch(() => undefined);
    if (this.disposeRequested) void this.dispose();
  }

  /** Defer teardown until active session subscriptions have detached. */
  // 使用中のセッションが監視の購読を解除するまで、後片付けを延期する。
  requestDispose(): Promise<void> | undefined {
    this.disposeRequested = true;
    return this.watchers.size === 0 ? this.dispose() : undefined;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unregisterWriteObserver();
    this.pendingWrittenTexts.clear();
    for (const registration of this.watchers.values()) {
      registration.cancelDeletion();
      registration.unwatch();
    }
    this.watchers.clear();
    this.projects.clear();
    this.user = undefined;
    const watcher = this.watcher;
    this.watcher = undefined;
    this.watcherStart = undefined;
    await Promise.allSettled([watcher?.stop(), ...this.pendingStops]);
  }
}

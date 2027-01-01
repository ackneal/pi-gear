import { resolve } from "node:path";
import type {
  FileItem,
  GrepOptions,
  GrepResult,
  MixedSearchResult,
  MultiGrepOptions,
  SearchOptions,
  SearchResult,
  WatchEvent,
} from "@ff-labs/fff-bun";
import type { FilesystemAccess } from "../execution/filesystem/access.ts";
import type { FffClient } from "../lifecycle/fff-client.ts";
import type { GlobOptions } from "../lifecycle/fff-protocol.ts";
import { FFF_VERSION } from "../lifecycle/fff-version.ts";

export interface WorkspaceSearchStatus {
  readonly version: string;
  readonly state: "indexing" | "ready" | "error" | "stopped";
  readonly indexedFiles: number;
  readonly watcherReady: boolean;
  readonly contentIndex: boolean;
  readonly sharedSidecar: boolean;
  readonly error?: string;
}

export type WorkspaceChangeListener = (events: readonly WatchEvent[]) => void;
export type WorkspaceSearchClient = Pick<FffClient, "request" | "subscribe">;

export class WorkspaceSearch {
  readonly root: string;
  readonly access: FilesystemAccess;
  private readonly client: WorkspaceSearchClient;
  private readonly listeners = new Set<WorkspaceChangeListener>();
  private unsubscribe: (() => Promise<void>) | undefined;
  private subscriptionPending = false;
  private subscriptionRetry: ReturnType<typeof setTimeout> | undefined;
  private subscriptionFailures = 0;
  private focusFile: string | undefined;
  private readonly pendingQueries = new Map<string, Set<string>>();

  constructor(cwd: string, access: FilesystemAccess, client: WorkspaceSearchClient) {
    this.root = resolve(cwd);
    this.access = access;
    this.client = client;
  }

  async fileSearch(query: string, options: SearchOptions = {}): Promise<SearchResult> {
    const result = await this.client.request("fileSearch", {
      query,
      options: this.withFocus(options),
    }) as SearchResult;
    const paths = result.items.map(({ relativePath }) => resolve(this.root, relativePath));
    this.pendingQueries.set(query, new Set(paths));
    return result;
  }

  glob(pattern: string, options: GlobOptions = {}): Promise<SearchResult> {
    return this.client.request("glob", {
      pattern,
      options: this.withFocus(options),
    }) as Promise<SearchResult>;
  }

  mixedSearch(query: string, options: SearchOptions = {}): Promise<MixedSearchResult> {
    return this.client.request("mixedSearch", {
      query,
      options: this.withFocus(options),
    }) as Promise<MixedSearchResult>;
  }

  grep(query: string, options: GrepOptions): Promise<GrepResult> {
    return this.client.request("grep", { query, options }) as Promise<GrepResult>;
  }

  multiGrep(options: MultiGrepOptions): Promise<GrepResult> {
    return this.client.request("multiGrep", options) as Promise<GrepResult>;
  }

  async files(): Promise<FileItem[]> {
    return this.filterInventory(await this.client.request("files") as FileItem[]);
  }

  async dirtyFiles(): Promise<FileItem[]> {
    return this.filterInventory(await this.client.request("dirtyFiles") as FileItem[]);
  }

  onChange(listener: WorkspaceChangeListener): () => void {
    this.listeners.add(listener);
    this.ensureSubscription();

    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        if (this.subscriptionRetry) clearTimeout(this.subscriptionRetry);
        this.subscriptionRetry = undefined;
        this.subscriptionFailures = 0;
        if (this.unsubscribe) {
          const unsubscribe = this.unsubscribe;
          this.unsubscribe = undefined;
          void unsubscribe().catch(() => undefined);
        }
      }
    };
  }

  recordFocus(path: string): void {
    const absolute = resolve(this.root, path);
    this.focusFile = absolute;
    for (const [query, candidates] of this.pendingQueries) {
      if (!candidates.has(absolute)) continue;
      void this.trackQuery(query, absolute).catch(() => undefined);
      this.pendingQueries.delete(query);
    }
  }

  async trackQuery(query: string, selectedFilePath: string): Promise<void> {
    await this.client.request("trackQuery", {
      query,
      selectedFilePath: resolve(this.root, selectedFilePath),
    });
  }

  async status(): Promise<WorkspaceSearchStatus> {
    try {
      const value = await this.client.request("status") as {
        progress: {
          scannedFilesCount: number;
          isScanning: boolean;
          isWatcherReady: boolean;
          isWarmupComplete: boolean;
        };
        health: { version?: string };
      };
      const indexing = value.progress.isScanning || !value.progress.isWarmupComplete;
      return {
        version: value.health.version ?? FFF_VERSION,
        state: indexing ? "indexing" : "ready",
        indexedFiles: value.progress.scannedFilesCount,
        watcherReady: value.progress.isWatcherReady,
        contentIndex: true,
        sharedSidecar: true,
      };
    } catch (error) {
      return {
        version: FFF_VERSION,
        state: "error",
        indexedFiles: 0,
        watcherReady: false,
        contentIndex: true,
        sharedSidecar: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private ensureSubscription(): void {
    if (this.unsubscribe || this.subscriptionPending || this.subscriptionRetry || this.listeners.size === 0) return;

    this.subscriptionPending = true;
    void this.client.subscribe((events) => {
      for (const current of this.listeners) current(events);
    }).then((unsubscribe) => {
      this.subscriptionPending = false;
      this.subscriptionFailures = 0;
      if (this.listeners.size === 0) {
        void unsubscribe().catch(() => undefined);
        return;
      }
      this.unsubscribe = unsubscribe;
    }).catch(() => {
      this.subscriptionPending = false;
      if (this.listeners.size === 0 || this.subscriptionFailures >= 3) return;

      const delay = Math.min(25 * (2 ** this.subscriptionFailures), 100);
      this.subscriptionFailures++;
      this.subscriptionRetry = setTimeout(() => {
        this.subscriptionRetry = undefined;
        this.ensureSubscription();
      }, delay);
    });
  }

  private async filterInventory(items: FileItem[]): Promise<FileItem[]> {
    const paths = items.map(({ relativePath }) => resolve(this.root, relativePath));
    const allowed = new Set(await this.access.filter(paths));
    return items.filter(({ relativePath }) => allowed.has(resolve(this.root, relativePath)));
  }

  private withFocus<T extends { currentFile?: string }>(options: T): T {
    return this.focusFile ? { ...options, currentFile: this.focusFile } : options;
  }
}

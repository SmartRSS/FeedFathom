import {
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  flush,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
  type Accessor,
} from "solid-js";
import {
  articleResponse,
  articlesResponse,
  folderResponse,
  removedArticlesResponse,
  removedIdResponse,
  type sessionResponse,
  snoozedSourceResponse,
  successResponse,
  treeResponse,
  updatedFolderResponse,
  type ArticleSummary,
  type TreeNode,
} from "#shared/contracts/responses.ts";
import {
  articlesRequest,
  createFolderRequest,
  readArticlesRequest,
  refreshSourceRequest,
  removeArticlesRequest,
  removeFolderRequest,
  removeSourceRequest,
  snoozeSourceRequest,
  updateFolderRequest,
} from "#shared/contracts/requests.ts";
import { cachedTreeQuery } from "./sw-protocol.ts";
import { SourceRefreshWaiter } from "./source-refresh-waiter.ts";
import {
  articleScope,
  filterTree,
  findNode,
  findParentFolderUid,
  isEmptyFolder,
  isSnoozedNode,
  readStateDeltas,
  searchScope,
  snoozePresets,
  snoozeUntilIso,
  totalUnread,
  treeNodeKey,
  treeTabStopKey,
  withDecrementedUnread,
  withTodayNode,
  withUnreadCounts,
  type ListNode,
  type ListScope,
} from "./feed-tree.ts";
import {
  createThrottledRecorder,
  ratioToScrollTop,
  ReadingSessionStore,
  scrollRatio,
  takeUpdateReload,
  UPDATE_RELOAD_EVENT,
  type AppSnapshot,
} from "./reading-session.ts";
import {
  restoredArticleId,
  restoredSelection,
  SessionRestore,
} from "./session-restore.ts";
import {
  removalOutcome,
  soleSelectedIndex,
  transitionArticleSelection,
} from "./article-selection.ts";
import { ArticleChanges, withChangedCounts } from "./article-changes.ts";
import {
  ArticleList,
  emptyListState,
  isArticleFilter,
  type ArticleFilter,
  type EmptyListState,
  indexesOf,
  withRowsReturned,
} from "./article-list.ts";
import { articlePageSize } from "#shared/contracts/limits.ts";
import { readerHidden } from "./panes.ts";
import { api, failureDetails, messageOf, requestSession } from "./api.ts";
import {
  FailingFeedPanel,
  FailureDetails,
  type RetryState,
} from "./failure-details.tsx";
import { deleteTrace } from "./delete-trace.ts";
import {
  cursorPublishedAtHeader,
  deleteTraceHeader,
  unreadCountsHeader,
} from "#shared/contracts/headers.ts";
import { createExtensionReaderBridge } from "./extension-reader.ts";
import { displayModes, ReaderState } from "./reader-content.ts";
import { FeedDiscovery } from "./feed-discovery.tsx";
import {
  articleSearchBox,
  backgroundPoll,
  feedFilterBox,
  markReadPolicy,
  rememberReadingPosition,
  resolvedTheme,
  todayView,
} from "./preferences.ts";
import { observeScrollPast } from "./scroll-past.ts";
import { ContextMenu, type ContextMenuItem } from "./context-menu.tsx";
import { shareArticle } from "./share-article.ts";
import {
  confirmDialog,
  helpDialog,
  isDialogOpen,
  promptDialog,
} from "./dialog.tsx";
import {
  isTextEntry,
  mapArticleKey,
  type ArticleCommand,
} from "./keyboard-shortcuts.ts";
import { ArticleFetches, saveData } from "./reading-prefetch.ts";
import { showUnreadTotal } from "./news-signal.ts";
import { createNewArticleSignal } from "./new-article-signal.ts";
import { createOfflineSync } from "./offline-sync.ts";
import { classifyFetchFailure } from "#shared/util/fetch-failure.ts";
import { ArticleMarkup } from "./article-markup.tsx";
import { generateBoundaryDates, getDateGroup } from "./date-group.ts";
import { Enclosures } from "./enclosures.tsx";
import { formatDate, formatDay, formatRowDate } from "./format-date.ts";
import {
  AppLink,
  BackButton,
  OptionsButton,
  ToolbarButton,
} from "./page-toolbar.tsx";
import { ReaderHeader } from "./reader-header.tsx";
import {
  closeDiscovery,
  discovery,
  focusPane,
  handleUnauthorized,
  navigate,
  openDiscovery,
  pane,
  route,
  whenPaneShown,
} from "./shell.ts";
import { ForEachNode, TreeItem, type TreeRows } from "./tree-item.tsx";
import addFolderRaw from "./assets/icons/Document/folder-add-fill.svg?raw";
import addRaw from "./assets/icons/System/add-box-fill.svg?raw";
import checkCircleRaw from "./assets/icons/System/check-circle-fill.svg?raw";
import dotCircleRaw from "./assets/icons/System/dot-circle-fill.svg?raw";
import editRaw from "./assets/icons/System/pencil-fill.svg?raw";
import refreshRaw from "./assets/icons/System/refresh-fill.svg?raw";
import removeRaw from "./assets/icons/System/delete-bin-7-fill.svg?raw";
import selectAllRaw from "./assets/icons/System/list-check-fill.svg?raw";
import shareRaw from "./assets/icons/System/share-fill.svg?raw";

const shimmerDelayMs = 120;
const shimmerSoon = (element: HTMLElement) =>
  setTimeout(() => element.classList.add("shimmer"), shimmerDelayMs);

const TREE_SKELETON_NAMES = [
  "Example Feed Name",
  "A Longer Podcast Title",
  "Short Blog",
  "Weekly Newsletter Digest",
];

const ARTICLE_SKELETON_TITLES = [
  "An Example Article Headline Goes Here",
  "Shorter Headline",
  "A Somewhat Longer Article Title About Something",
  "Another Example Headline",
];

const READER_SKELETON_PARAGRAPHS = [
  "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod",
  "Tempor incididunt ut labore et dolore magna aliqua ut enim ad minim",
  "Veniam quis nostrud exercitation ullamco laboris nisi ut aliquip",
  "Ex ea commodo consequat duis aute irure dolor",
  "In reprehenderit in voluptate velit esse cillum dolore eu fugiat",
  "Nulla pariatur excepteur sint occaecat",
];

const dayMs = 24 * 60 * 60 * 1000;

const emptyMessages: Partial<Record<EmptyListState, string>> = {
  caughtUp: "All caught up.",
  feedsFailed: "Nothing to list until the feeds load.",
  noMatches: "No articles match that.",
  pickFeed: "Select a feed to read.",
};

const keyList = (key: string | undefined) => (key === undefined ? [] : [key]);

function createFlags(active: Accessor<readonly (number | string)[]>) {
  const flags = createProjection<Record<string, boolean>>((draft) => {
    const next = new Set(active().map(String));
    for (const key of Object.keys(draft)) if (!next.has(key)) delete draft[key];
    for (const key of next) draft[key] = true;
  }, {});
  return (key: number | string) => flags[String(key)] === true;
}

async function cachedTree(): Promise<TreeNode[] | undefined> {
  if (!navigator.serviceWorker?.controller) return undefined;
  try {
    return (
      await api(`/tree?${cachedTreeQuery}`, treeResponse, {
        cache: "only-if-cached",
        mode: "same-origin",
      })
    ).tree;
  } catch {
    return undefined;
  }
}

function parseUnreadCountsHeader(
  response: Response,
): Map<string, number> | undefined {
  const raw = response.headers.get(unreadCountsHeader);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return undefined;
  const counts = new Map<string, number>();
  for (const [sourceUid, count] of Object.entries(parsed)) {
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      return undefined;
    counts.set(sourceUid, count);
  }
  return counts;
}

type Details = ReturnType<typeof failureDetails>;

const sessionRetryFirstMs = 1000;
const sessionRetryMaxMs = 60_000;

const articlesNoun = (count: number) =>
  count === 1 ? "Article" : `${count} articles`;

export function Dashboard() {
  const preview = createMemo(() => {
    const current = route();
    return current.name === "preview" ? current : undefined;
  });
  let disposed = false;
  let sourcesPaneElement: HTMLElement | undefined;
  let addSourceButton: HTMLButtonElement | undefined;
  let propertiesButton: HTMLButtonElement | undefined;
  let articleListElement: HTMLDivElement | undefined;
  let readerPaneElement: HTMLElement | undefined;
  let readerElement: HTMLDivElement | undefined;

  const [problem, setProblem] = createSignal<{
    details?: ReturnType<typeof failureDetails>;
    message: string;
  }>();
  const reportError = (cause: unknown, fallback: string) => {
    if (handleUnauthorized(cause)) return;
    setProblem({
      details: failureDetails(cause),
      message: messageOf(cause, fallback),
    });
  };
  const reportMessage = (message: string) => setProblem({ message });
  const clearProblem = () => setProblem(undefined);
  const [liveText, setLiveText] = createSignal("");
  const announce = (message: string) => {
    setLiveText("");
    setTimeout(() => setLiveText(message), 100);
  };
  const [session, setSession] = createSignal<typeof sessionResponse.infer>();
  let sessionRetry: ReturnType<typeof setTimeout> | undefined;
  const loadSession = (retryAfterMs: number) => {
    requestSession().then(setSession, () => {
      sessionRetry = setTimeout(
        () => loadSession(Math.min(retryAfterMs * 2, sessionRetryMaxMs)),
        retryAfterMs,
      );
    });
  };
  loadSession(sessionRetryFirstMs);
  onCleanup(() => clearTimeout(sessionRetry));
  const isAdmin = () => session()?.user?.isAdmin ?? false;

  const [tree, setTree] = createSignal<TreeNode[]>([]);
  const [treeFilter, setTreeFilter] = createSignal("");
  const [treeLoading, setTreeLoading] = createSignal(true);
  const [treeFailed, setTreeFailed] = createSignal<{
    details: ReturnType<typeof failureDetails>;
    message: string;
  }>();
  const [authenticated, setAuthenticated] = createSignal(false);
  const [selectedNode, setSelectedNode] = createSignal<ListNode>();
  const visibleTree = createMemo(() =>
    filterTree(withTodayNode(tree(), todayView.get()), treeFilter()),
  );
  const editableNode = () => {
    const node = selectedNode();
    return node?.type === "view" ? undefined : node;
  };
  const feedsUnavailable = () => Boolean(treeFailed()) && !tree().length;
  const feedsPending = () => treeLoading() && !tree().length;
  const feedsMissing = () => feedsPending() || feedsUnavailable();
  const sourceNames = createMemo(() => {
    const names = new Map<string, string>();
    const stack: TreeNode[] = [...tree()];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (node.type === "source") names.set(node.uid, node.name);
      else stack.push(...node.children);
    }
    return names;
  });

  const [searchTerms, setSearchTerms] = createSignal("");
  const [activeSearch, setActiveSearch] = createSignal("");
  const [articleFilter, setArticleFilter] =
    createSignal<ArticleFilter>("unread");
  const changes = new ArticleChanges();
  const list = new ArticleList(
    async (scope, cursor, signal) => {
      const filter = articleFilter();
      await changes.marksSettled(filter);
      return api("/articles", articlesResponse, {
        headers: cursor
          ? { [cursorPublishedAtHeader]: cursor.publishedAt }
          : {},
        json: {
          filter,
          ...scope,
          ...(cursor ? { cursor: cursor.id } : {}),
        },
        method: "POST",
        request: articlesRequest,
        signal,
      });
    },
    changes,
    articleFilter,
  );
  createEffect(
    () => !feedFilterBox.get() && Boolean(treeFilter()),
    (stale) => {
      if (stale) setTreeFilter("");
    },
  );
  createEffect(articleSearchBox.get, (shown) => {
    if (shown) return;
    setSearchTerms("");
    untrack(() => void exitSearch());
  });

  const [listFailed, setListFailed] = createSignal(false);
  let listedRequest: string | undefined;

  const [selectedIndexes, setSelectedIndexes] = createSignal(new Set<number>());
  const [focusedIndex, setFocusedIndex] = createSignal(0);
  const [selectionAnchor, setSelectionAnchor] = createSignal<number>();
  const isFocused = createFlags(() => [focusedIndex()]);
  const isSelected = createFlags(() => [...selectedIndexes()]);
  const selected = () => {
    const index = soleSelectedIndex(selectedIndexes());
    return index === undefined ? undefined : list.rows()[index];
  };

  const fetches = new ArticleFetches((id, signal) =>
    api(`/article?article=${id}`, articleResponse, { signal }),
  );
  const reader = new ReaderState({
    bridge: createExtensionReaderBridge(),
    clearAlert: clearProblem,
    fetches,
    notice: reportMessage,
    reportError,
  });
  const probeReader = () => void reader.probe();
  addEventListener("focus", probeReader);
  onCleanup(() => {
    removeEventListener("focus", probeReader);
    reader.dispose();
  });

  const restore = new SessionRestore(
    new ReadingSessionStore({
      local: localStorage,
      remember: () => untrack(rememberReadingPosition.get),
      resumingUpdate: takeUpdateReload(),
      session: sessionStorage,
    }),
  );
  const selectedRows = () => {
    const rows = list.rows();
    return [...selectedIndexes()].flatMap((index) => rows[index] ?? []);
  };
  const listState = () => {
    const rows = list.rows();
    const idAt = (index: number | undefined) =>
      index === undefined ? undefined : rows[index]?.id;
    return {
      anchorId: idAt(selectionAnchor()),
      focusedId: idAt(focusedIndex()),
      loadedCount: rows.length,
      search: activeSearch() || undefined,
      selectedIds: selectedRows().map((article) => article.id),
    };
  };
  createEffect(
    () => {
      const state = listState();
      return selectedNode() || state.search ? state : undefined;
    },
    (state) => {
      if (state) restore.record(state);
    },
  );
  const recordListScroll = createThrottledRecorder((top: number) =>
    restore.record({ listScrollTop: top }),
  );
  const recordReaderScroll = createThrottledRecorder((element: HTMLElement) => {
    const id = reader.opened()?.id;
    if (id !== undefined && !restore.restoring())
      restore.store.recordReaderScroll(id, scrollRatio(element));
  });
  const saveForUpdateReload = () => {
    const node = selectedNode();
    if (!node && !activeSearch()) return;
    const articleId = reader.opened()?.id;
    restore.store.saveBeforeReload(
      {
        ...listState(),
        articleFilter: articleFilter(),
        articleId,
        listScrollTop: articleListElement?.scrollTop ?? 0,
        nodeType: node?.type ?? "source",
        nodeUid: node?.uid ?? "",
      },
      articleId !== undefined && readerElement
        ? { id: articleId, ratio: scrollRatio(readerElement) }
        : undefined,
    );
  };
  addEventListener(UPDATE_RELOAD_EVENT, saveForUpdateReload);
  onCleanup(() =>
    removeEventListener(UPDATE_RELOAD_EVENT, saveForUpdateReload),
  );
  createEffect(reader.displayed, (item) => {
    if (!item) return;
    const ratio = restore.takeReaderScroll(item.article.id);
    if (ratio === undefined) return;
    queueMicrotask(() =>
      whenPaneShown(() => {
        if (!readerElement) return;
        readerElement.scrollTop = ratioToScrollTop(
          ratio,
          readerElement.scrollHeight,
          readerElement.clientHeight,
        );
      }),
    );
  });

  const unreadTotal = createMemo(() => totalUnread(tree()));
  onSettled(() => showUnreadTotal(unreadTotal));
  let treeAbortController: AbortController | undefined;
  let treeRequestPromise: Promise<TreeNode[]> | undefined;
  const refreshWaiter = new SourceRefreshWaiter();
  let cancelRetryWait: (() => void) | undefined;
  let cancelSubscribeWait: (() => void) | undefined;
  onCleanup(() => {
    disposed = true;
    treeAbortController?.abort();
    refreshWaiter.dispose();
  });
  const newArticles = createNewArticleSignal({
    enabled: backgroundPoll.get,
    hidden: () => document.hidden,
    listening: () => authenticated() && backgroundPoll.get(),
    loadTree,
    onPollFailure: handleUnauthorized,
    onSourceEvent: (event) => refreshWaiter.notify(event.sourceId),
  });
  createOfflineSync(tree, authenticated);

  const showDiscovery = () => preview() !== undefined || discovery();
  const [discoveryFolder, setDiscoveryFolder] = createSignal<string>();
  const [editingSource, setEditingSource] =
    createSignal<Extract<TreeNode, { type: "source" }>>();
  const editedSource = createMemo(() => {
    const source = editingSource();
    return (
      source && {
        homeUrl: source.homeUrl,
        name: source.name,
        parentUid: findParentFolderUid(tree(), source.uid),
        uid: source.uid,
        xmlUrl: source.xmlUrl,
      }
    );
  });
  const [contextMenu, setContextMenu] = createSignal<
    { items: ContextMenuItem[]; key: string; x: number; y: number } | undefined
  >();

  const [retryState, setRetryState] = createSignal<RetryState>("idle");
  async function retrySelectedSource() {
    const node = selectedNode();
    if (node?.type !== "source") return;
    const sourceId = Number(node.uid);
    cancelRetryWait?.();
    cancelRetryWait = undefined;
    setRetryState("sending");
    let settled = false;
    const cancel = refreshWaiter.wait(sourceId, 15_000, () => {
      settled = true;
      cancelRetryWait = undefined;
      setRetryState("idle");
      if (!disposed) void refreshCurrentView();
    });
    cancelRetryWait = cancel;
    try {
      await api("/source/refresh", successResponse, {
        json: { sourceId },
        method: "POST",
        request: refreshSourceRequest,
      });
      if (!settled) setRetryState("queued");
    } catch (cause) {
      cancel();
      cancelRetryWait = undefined;
      setRetryState("idle");
      reportError(cause, "Could not fetch the feed again");
    }
  }

  async function loadTree(): Promise<TreeNode[]> {
    treeAbortController?.abort();
    const controller = new AbortController();
    treeAbortController = controller;
    const attempt: Promise<TreeNode[]> = changes.watchDuring(async (watch) => {
      try {
        const { tree: loaded } = await api("/tree", treeResponse, {
          signal: controller.signal,
        });
        return withChangedCounts(loaded, tree(), watch);
      } catch (cause) {
        if (
          cause instanceof DOMException &&
          cause.name === "AbortError" &&
          treeAbortController !== controller
        ) {
          return treeRequestPromise ?? Promise.reject(cause);
        }
        throw cause;
      }
    });
    treeRequestPromise = attempt;
    const nextTree = await attempt;
    if (controller.signal.aborted) return nextTree;
    setTreeFailed(undefined);
    applyTree(nextTree);
    return nextTree;
  }
  function applyTree(nextTree: TreeNode[]) {
    setTree(nextTree);
    const current = selectedNode();
    if (current && current.type !== "view")
      setSelectedNode(findNode(nextTree, current.type, current.uid));
  }
  const applyUnreadDeltas = (deltas: Map<string, number>) =>
    applyTree(withDecrementedUnread(tree(), deltas));
  const focusTreeRow = (key?: string) =>
    sourcesPaneElement
      ?.querySelector<HTMLElement>(
        key === undefined ? ".source" : `[data-tree-key="${key}"]`,
      )
      ?.focus();
  const revealTree = () => {
    if (!treeLoading()) return;
    setTreeLoading(false);
    queueMicrotask(() => {
      if (document.activeElement && document.activeElement !== document.body)
        return;
      focusTreeRow();
    });
  };

  onSettled(() => void boot());
  async function boot() {
    void reader.probe();
    const snapshot = restore.store.takeSnapshot();
    const restored = preview() ? undefined : snapshot;
    if (restored) restore.begin();
    const restoredArticle = restored && restoredArticleId(restored);
    if (restoredArticle !== undefined && !saveData())
      fetches.fetchAhead(restoredArticle);
    try {
      const unloaded = tree();
      const fresh = loadTree();
      const early = await Promise.race([
        fresh.then(
          () => undefined,
          () => undefined,
        ),
        cachedTree(),
      ]);
      if (early && !disposed && tree() === unloaded) {
        setTree(early);
        revealTree();
      }
      const nextTree = await fresh;
      if (disposed) return;
      setAuthenticated(true);
      if (restored && restore.restoring()) await restoreFrom(restored);
      newArticles.start(nextTree);
    } catch (cause) {
      if (disposed || handleUnauthorized(cause)) return;
      restore.cancel();
      setTreeFailed({
        details: failureDetails(cause),
        message: messageOf(cause, "Could not load your feeds."),
      });
    } finally {
      revealTree();
    }
    if (resolvedTheme() !== "high-contrast")
      setTimeout(
        () =>
          announce(
            "A high-contrast theme is available in accessibility settings.",
          ),
        2000,
      );
  }

  async function restoreFrom(snapshot: AppSnapshot) {
    const node = findNode(
      withTodayNode(tree(), todayView.get()),
      snapshot.nodeType,
      snapshot.nodeUid,
    );
    const search = articleSearchBox.get() ? snapshot.search : undefined;
    if (!node && !search) {
      restore.abandon();
      return;
    }
    setArticleFilter(snapshot.articleFilter);
    flush();
    if (search) {
      if (node) setSelectedNode(node);
      setSearchTerms(search);
      await runSearch(search, snapshot);
    } else if (node) await select(node, snapshot);
  }

  function selectRows(indexes: Set<number>, rows = list.rows()) {
    setSelectedIndexes(indexes);
    const index = soleSelectedIndex(indexes);
    const article = index === undefined ? undefined : rows[index];
    if (!article) {
      reader.close();
      return;
    }
    const listSignal = list.signal;
    void reader.open(
      article,
      () => !listSignal.aborted && selected()?.id === article.id,
      (opened) => {
        restore.record({ articleId: opened.id });
        if (
          markReadPolicy.get() === "on-open" &&
          !article.read &&
          articleFilter() === "all"
        )
          void markArticlesRead([article.id], true);
        if (reader.mode() === "FEED")
          fetches.prefetchAround(
            list.rows(),
            soleSelectedIndex(selectedIndexes()),
            opened.id,
          );
      },
    );
  }
  function emptyList() {
    listedRequest = undefined;
    setListFailed(false);
    list.clear();
    selectRows(new Set());
    setFocusedIndex(0);
    setSelectionAnchor(undefined);
  }

  async function showList(scope: ListScope, snapshot?: AppSnapshot) {
    const request = JSON.stringify([scope, articleFilter()]);
    if (request !== listedRequest) emptyList();
    selectRows(new Set());
    setListFailed(false);
    let rows: ArticleSummary[] | undefined;
    try {
      rows = await list.load(scope, snapshot?.loadedCount);
    } catch (cause) {
      setListFailed(true);
      reportError(cause, "Could not load articles");
      if (snapshot) restore.abandon();
      return;
    }
    if (!rows) return;
    listedRequest = request;
    if (rows.length < articlePageSize) topUpArticles();
    const resumed = snapshot && restoredSelection(rows, snapshot);
    if (snapshot && resumed) {
      const indexes = new Set(resumed.indexes);
      selectRows(indexes, rows);
      setSelectionAnchor(resumed.anchor);
      queueMicrotask(() => focusArticleAt(resumed.focus));
      const index = soleSelectedIndex(indexes);
      const opened = index === undefined ? undefined : rows[index];
      if (opened) {
        restore.resumeReaderAt(opened.id);
        focusPane("reader");
      }
      queueMicrotask(() =>
        requestAnimationFrame(() => {
          if (articleListElement)
            articleListElement.scrollTop = snapshot.listScrollTop;
          restore.finish();
        }),
      );
      return;
    }
    const opensFirst = rows.length > 0 && !readerHidden();
    selectRows(new Set(opensFirst ? [0] : []), rows);
    setSelectionAnchor(rows.length ? 0 : undefined);
    queueMicrotask(() => focusArticleAt(0));
    restore.record({
      articleFilter: articleFilter(),
      articleId: opensFirst ? rows[0]?.id : undefined,
      listScrollTop: 0,
    });
    if (snapshot) restore.abandon();
  }

  async function select(node: ListNode, snapshot?: AppSnapshot) {
    if (!snapshot) restore.cancel();
    focusPane("articles");
    setSearchTerms("");
    setActiveSearch("");
    setSelectedNode(node);
    restore.record({
      articleFilter: articleFilter(),
      listScrollTop: 0,
      nodeType: node.type,
      nodeUid: node.uid,
    });
    if (isEmptyFolder(node)) {
      emptyList();
      if (snapshot) restore.abandon();
      return;
    }
    await showList(articleScope(node), snapshot);
  }
  async function runSearch(terms: string, snapshot?: AppSnapshot) {
    const query = terms.trim();
    if (!query) {
      await exitSearch();
      return;
    }
    if (!activeSearch() && !snapshot) {
      setArticleFilter("all");
      flush();
    }
    setActiveSearch(query);
    focusPane("articles");
    clearProblem();
    await showList(searchScope(query), snapshot);
  }
  async function exitSearch() {
    if (!activeSearch()) return;
    setActiveSearch("");
    const node = selectedNode();
    if (node) await select(node);
    else list.clear();
  }
  async function reloadList() {
    const search = activeSearch();
    const node = selectedNode();
    if (search) await runSearch(search);
    else if (node) await select(node);
  }
  function changeArticleFilter(next: ArticleFilter) {
    if (next === articleFilter()) return;
    setArticleFilter(next);
    flush();
    void reloadList();
  }
  async function refreshCurrentView() {
    try {
      await newArticles.refresh();
      await reloadList();
    } catch (cause) {
      reportError(cause, "Could not refresh articles");
    }
  }

  async function loadMoreArticles(element: HTMLElement) {
    if (element.scrollHeight - element.scrollTop - element.clientHeight > 600)
      return;
    try {
      const count = await list.loadMore();
      if (count === undefined) return;
      topUpArticles();
      if (count) announce(`Loaded ${count} more articles.`);
    } catch (cause) {
      reportError(cause, "Could not load more articles");
    }
  }
  function topUpArticles() {
    queueMicrotask(() => {
      if (articleListElement) void loadMoreArticles(articleListElement);
    });
  }

  function dropRows(indexes: Set<number>) {
    const { nextIndex, remaining } = removalOutcome(list.rows(), indexes);
    const next = remaining[nextIndex] ? nextIndex : undefined;
    list.setRows(remaining);
    topUpArticles();
    selectRows(new Set(next === undefined ? [] : [next]), remaining);
    setSelectionAnchor(next);
    queueMicrotask(() => focusArticleAt(next ?? 0));
  }
  const allSelectedRead = () => {
    const chosen = selectedRows();
    return chosen.length > 0 && chosen.every((article) => article.read);
  };
  function setSelectedRead(read: boolean) {
    const ids = selectedRows().map((article) => article.id);
    if (!ids.length) return;
    clearProblem();
    void markArticlesRead(
      ids,
      read,
      `${articlesNoun(ids.length)} marked ${read ? "read" : "unread"}.`,
    );
  }
  async function markArticlesRead(
    ids: number[],
    read: boolean,
    announcement?: string,
  ) {
    const rows = list.rows();
    const affected = new Set(ids);
    const deltas = readStateDeltas(rows, ids, read);
    applyUnreadDeltas(deltas);
    if (articleFilter() === "all")
      list.setRows(
        rows.map((article) =>
          affected.has(article.id) ? { ...article, read } : article,
        ),
      );
    else dropRows(indexesOf(rows, affected));
    try {
      let unreadCounts: Map<string, number> | undefined;
      await changes.track(
        {
          ids,
          result: read ? "read" : "unread",
          sourceUids: [...deltas.keys()],
        },
        api("/articles", removedArticlesResponse, {
          json: { articleIdList: ids, read },
          method: "PATCH",
          onResponse: (response) => {
            unreadCounts = parseUnreadCountsHeader(response);
          },
          request: readArticlesRequest,
        }),
      );
      if (announcement) announce(announcement);
      if (read) restore.store.clearReaderScrolls(ids);
      if (unreadCounts) applyTree(withUnreadCounts(tree(), unreadCounts));
      else await loadTree();
    } catch (cause) {
      if (handleUnauthorized(cause)) return;
      await Promise.allSettled([reloadList(), loadTree()]);
      reportError(cause, "Could not update read state");
    }
  }
  function removeSelected(trigger?: Event) {
    const rows = list.rows();
    const indexes = new Set(
      [...selectedIndexes()].filter((index) => rows[index]),
    );
    const ids = [...indexes].flatMap((index) => rows[index]?.id ?? []);
    if (!ids.length) return;
    clearProblem();
    const listSignal = list.signal;
    let unreadCounts: Map<string, number> | undefined;
    const deltas = readStateDeltas(rows, ids, true);
    const deletion = changes.track(
      { ids, result: "removed", sourceUids: [...deltas.keys()] },
      api("/articles", removedArticlesResponse, {
        headers: { [deleteTraceHeader]: deleteTrace(trigger) },
        json: { removedArticleIdList: ids },
        method: "DELETE",
        onResponse: (response) => {
          unreadCounts = parseUnreadCountsHeader(response);
        },
        request: removeArticlesRequest,
      }),
    );
    applyUnreadDeltas(deltas);
    dropRows(indexes);
    deletion
      .then(() => {
        announce(`${articlesNoun(ids.length)} deleted.`);
        restore.store.clearReaderScrolls(ids);
        if (unreadCounts) {
          applyTree(withUnreadCounts(tree(), unreadCounts));
          return undefined;
        }
        return loadTree().catch((cause: unknown) =>
          reportError(cause, "Could not refresh your feeds"),
        );
      })
      .catch(async (cause: unknown) => {
        if (!listSignal.aborted) {
          const failed = new Set(ids);
          const restored = withRowsReturned(list.rows(), rows, failed);
          const returned = indexesOf(restored, failed);
          list.setRows(restored);
          selectRows(returned, restored);
          setFocusedIndex(Math.min(...returned));
          setSelectionAnchor(Math.min(...returned));
        } else if (list.withheld(ids)) await reloadList();
        reportError(cause, "Could not delete articles");
        loadTree().catch((reloadCause: unknown) =>
          reportError(reloadCause, "Could not refresh your feeds"),
        );
      });
  }

  createEffect(
    () =>
      markReadPolicy.get() === "on-scroll-past" &&
      !restore.restoring() &&
      !list.loading() &&
      list.rows(),
    (rows) => {
      if (!rows || !rows.length || !articleListElement) return undefined;
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      return observeScrollPast({
        eligible: (id) => {
          const article = rowsById.get(id);
          return (
            article !== undefined && !article.read && selected()?.id !== id
          );
        },
        flush: (ids) => void markArticlesRead(ids, true),
        list: articleListElement,
        passiveFirstPass: restore.takePassiveFirstPass(),
        rowId: (row) =>
          row instanceof HTMLElement
            ? rows[Number(row.dataset["index"])]?.id
            : undefined,
      });
    },
  );

  function focusArticleAt(index: number, options?: { scroll?: boolean }) {
    setFocusedIndex(index);
    whenPaneShown(() => {
      const row = articleListElement?.querySelector<HTMLElement>(
        `[data-index="${index}"]`,
      );
      row?.focus({ preventScroll: true });
      if (options?.scroll ?? true) row?.scrollIntoView({ block: "nearest" });
    });
  }
  function selectArticle(index: number, event?: MouseEvent | KeyboardEvent) {
    const next = transitionArticleSelection(
      selectedIndexes(),
      index,
      selectionAnchor(),
      event,
    );
    focusArticleAt(index);
    setSelectionAnchor(next.anchor);
    selectRows(next.indexes);
  }
  function moveTo(index: number, event: KeyboardEvent) {
    if (!list.rows().length) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) focusArticleAt(index);
    else selectArticle(index, event);
  }
  function moveSelection(offset: number, event: KeyboardEvent) {
    const count = list.rows().length;
    moveTo((focusedIndex() + offset + count) % count, event);
  }
  function toggleSelectionAtCursor() {
    const index = focusedIndex();
    const indexes = new Set(selectedIndexes());
    if (indexes.has(index)) indexes.delete(index);
    else indexes.add(index);
    setSelectionAnchor(index);
    selectRows(indexes);
  }
  function selectAll() {
    selectRows(new Set(list.rows().map((_, index) => index)));
  }
  function openOriginalInNewTab() {
    for (const index of selectedIndexes()) {
      const url = list.rows()[index]?.url;
      if (url) window.open(url, "_blank", "noopener");
    }
  }
  function showReaderPane() {
    focusPane("reader");
    whenPaneShown(() => readerPaneElement?.focus({ preventScroll: true }));
  }
  function backToList() {
    focusPane("articles");
    focusArticleAt(focusedIndex());
  }
  function readAtCursor() {
    if (!list.rows()[focusedIndex()]) return;
    selectArticle(focusedIndex());
    showReaderPane();
  }
  function showFeedsPane(event: KeyboardEvent) {
    const node = selectedNode();
    if (!node) return;
    event.preventDefault();
    focusPane("sources");
    whenPaneShown(() => focusTreeRow(treeNodeKey(node)));
  }
  function handleArticleKeys(event: KeyboardEvent) {
    const command = mapArticleKey(event);
    if (!command || isTextEntry(event.target) || isDialogOpen()) return;
    const prevented = (run: () => void) => () => {
      event.preventDefault();
      run();
    };
    const actions: Record<ArticleCommand, () => void> = {
      delete: prevented(() => removeSelected(event)),
      first: () => moveTo(0, event),
      help: prevented(() => void helpDialog()),
      last: () => moveTo(list.rows().length - 1, event),
      next: () => moveSelection(1, event),
      open: prevented(() =>
        pane() === "reader" ? backToList() : showReaderPane(),
      ),
      openOriginal: prevented(openOriginalInNewTab),
      previous: () => moveSelection(-1, event),
      read: prevented(readAtCursor),
      refresh: prevented(() => void refreshCurrentView()),
      selectAll: prevented(selectAll),
      toFeeds: () => showFeedsPane(event),
      toggleRead: prevented(() => setSelectedRead(!allSelectedRead())),
      toggleSelection: prevented(toggleSelectionAtCursor),
    };
    actions[command]();
  }
  function handleReaderKeys(event: KeyboardEvent) {
    if (mapArticleKey(event) !== "open") return;
    if (isTextEntry(event.target) || isDialogOpen()) return;
    event.preventDefault();
    backToList();
  }

  async function shareSelected() {
    const article = selected();
    if (!article) return;
    const outcome = await shareArticle(article);
    if (outcome === "copied") announce("Article link copied to the clipboard.");
    else if (outcome === "failed")
      reportMessage("Could not share the article.");
  }
  async function copyToClipboard(url: string, announcement: string) {
    try {
      await navigator.clipboard.writeText(url);
      announce(announcement);
    } catch {
      reportMessage("Could not access the clipboard.");
    }
  }

  async function changeTree(send: () => Promise<unknown>, fallback: string) {
    clearProblem();
    try {
      await send();
      await loadTree();
      return true;
    } catch (cause) {
      reportError(cause, fallback);
      return false;
    }
  }
  async function addNewFolder() {
    const name = await promptDialog("New folder", "Folder name", {
      confirmLabel: "Create",
    });
    if (!name?.trim()) return;
    await changeTree(
      () =>
        api("/folders", folderResponse, {
          json: { name },
          method: "POST",
          request: createFolderRequest,
        }),
      "Could not create the folder",
    );
  }
  function discover(
    folder?: string,
    editing?: Extract<TreeNode, { type: "source" }>,
  ) {
    setDiscoveryFolder(folder);
    setEditingSource(editing);
    openDiscovery();
  }
  async function showProperties(node = editableNode()) {
    if (!node) return;
    if (node.type === "source") {
      discover(undefined, node);
      return;
    }
    const name = await promptDialog("Rename folder", "Folder name", {
      confirmLabel: "Rename",
      initial: node.name,
    });
    if (!name?.trim() || name === node.name) return;
    await changeTree(
      () =>
        api("/folders", updatedFolderResponse, {
          json: { folderId: Number(node.uid), folderName: name },
          method: "PATCH",
          request: updateFolderRequest,
        }),
      "Could not rename the folder",
    );
  }
  async function snoozeNode(
    node: Extract<TreeNode, { type: "source" }>,
    pausedUntil: string | null,
  ) {
    const snoozed = await changeTree(
      () =>
        api("/source/snooze", snoozedSourceResponse, {
          json: { pausedUntil, sourceId: Number(node.uid) },
          method: "PATCH",
          request: snoozeSourceRequest,
        }),
      pausedUntil === null
        ? "Could not unsnooze the feed"
        : "Could not snooze the feed",
    );
    if (snoozed)
      announce(pausedUntil === null ? "Feed unsnoozed." : "Feed snoozed.");
  }
  function openTreeContext(x: number, y: number, node: ListNode) {
    if (node.type === "view") return;
    const items: ContextMenuItem[] =
      node.type === "folder"
        ? [
            {
              kind: "action",
              label: "Rename folder",
              onSelect: () => void showProperties(node),
            },
            {
              danger: true,
              disabled: !isEmptyFolder(node),
              kind: "action",
              label: "Delete folder",
              onSelect: () => void removeNode(node),
            },
          ]
        : [
            {
              disabled: !node.homeUrl,
              kind: "action",
              label: "Open original site",
              onSelect: () => window.open(node.homeUrl, "_blank", "noopener"),
            },
            {
              kind: "action",
              label: "Copy feed URL",
              onSelect: () =>
                void copyToClipboard(
                  node.xmlUrl,
                  "Feed URL copied to the clipboard.",
                ),
            },
            {
              kind: "action",
              label: "Edit feed",
              onSelect: () => void showProperties(node),
            },
            { kind: "separator" },
            ...(isSnoozedNode(node)
              ? [
                  {
                    kind: "action",
                    label: "Unsnooze",
                    onSelect: () => void snoozeNode(node, null),
                  } as const,
                ]
              : []),
            ...snoozePresets.map((preset): ContextMenuItem => ({
              kind: "action",
              label: preset.label,
              onSelect: () =>
                void snoozeNode(node, snoozeUntilIso(preset.hours)),
            })),
            { kind: "separator" },
            {
              danger: true,
              kind: "action",
              label: "Unsubscribe",
              onSelect: () => void removeNode(node),
            },
          ];
    setContextMenu({ items, key: treeNodeKey(node), x, y });
  }
  async function removeNode(node = editableNode()) {
    if (!node) return;
    if (!isEmptyFolder(node) && node.type === "folder") {
      reportMessage("Folder is not empty");
      return;
    }
    if (
      !(await confirmDialog(
        `Delete "${node.name}"?`,
        node.type === "source"
          ? "You unsubscribe from this feed, and its articles leave your lists."
          : "The folder is removed. It holds no feeds.",
        { confirmLabel: "Delete", danger: true },
      ))
    )
      return;
    try {
      clearProblem();
      const id = Number(node.uid);
      await (node.type === "source"
        ? api("/source", removedIdResponse, {
            json: { removeSourceId: id },
            method: "DELETE",
            request: removeSourceRequest,
          })
        : api("/folders", removedIdResponse, {
            json: { removeFolderId: id },
            method: "DELETE",
            request: removeFolderRequest,
          }));
      const current = selectedNode();
      if (!current || treeNodeKey(current) !== treeNodeKey(node)) {
        await loadTree();
        const listsRemoved =
          node.type === "source" &&
          list.rows().some((item) => item.sourceId === Number(node.uid));
        const search = activeSearch();
        if (listsRemoved && search) await runSearch(search);
        else if (listsRemoved && current) await select(current);
        return;
      }
      setSelectedNode(undefined);
      emptyList();
      restore.store.clear();
      await loadTree();
      queueMicrotask(() => focusTreeRow());
    } catch (cause) {
      reportError(cause, "Could not delete it");
    }
  }

  function leaveDiscovery(): Promise<void> {
    if (!preview()) return closeDiscovery();
    navigate("/");
    return Promise.resolve();
  }

  const selectedKey = () => {
    const node = selectedNode();
    return node && treeNodeKey(node);
  };
  function SourcesPane() {
    const [focusedKey, setFocusedKey] = createSignal<string>();
    const tabStop = createMemo(() =>
      treeTabStopKey(visibleTree(), focusedKey()),
    );
    const rows: TreeRows = {
      isContext: createFlags(() => keyList(contextMenu()?.key)),
      isFocused: createFlags(() => keyList(tabStop())),
      isSelected: createFlags(() => keyList(selectedKey())),
      onContext: openTreeContext,
      onFocus: (item) => setFocusedKey(treeNodeKey(item)),
      select: (node) => void select(node),
    };
    const failedWithNoTree = () => (tree().length ? undefined : treeFailed());
    return (
      <aside
        aria-label="Feeds"
        class={[
          "dashboard-pane sources-pane",
          { "focused-pane": pane() === "sources" },
        ]}
        ref={sourcesPaneElement}
      >
        <div class="toolbar">
          <ToolbarButton
            icon={addRaw}
            label="add source"
            title="Add feed"
            ref={(element) => (addSourceButton = element)}
            onClick={() => discover()}
          />
          <ToolbarButton
            icon={addFolderRaw}
            label="add folder"
            title="Add folder"
            onClick={() => void addNewFolder()}
          />
          <ToolbarButton
            icon={editRaw}
            label="source properties"
            title="Edit"
            disabled={!editableNode()}
            ref={(element) => (propertiesButton = element)}
            onClick={() => void showProperties()}
          />
          <ToolbarButton
            icon={removeRaw}
            label="delete source"
            title="Delete"
            disabled={!editableNode()}
            onClick={() => void removeNode()}
          />
          <span />
          <OptionsButton class="only-mobile" />
        </div>
        <Show
          when={!treeLoading()}
          fallback={
            <>
              <Show when={feedFilterBox.get()}>
                <input
                  aria-label="Filter feeds"
                  class="tree-filter"
                  disabled
                  placeholder="Filter feeds"
                  type="search"
                />
              </Show>
              <ul class="tree skeleton" aria-hidden="true" ref={shimmerSoon}>
                <For each={[...Array(50).keys()]}>
                  {(index) => (
                    <li>
                      <div class="source">
                        <span class="node-icon skeleton-row" />
                        <span class="skeleton-text">
                          {
                            TREE_SKELETON_NAMES[
                              index % TREE_SKELETON_NAMES.length
                            ]
                          }
                        </span>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </>
          }
        >
          <Show
            when={tree().length > 0 || treeFailed()}
            fallback={
              <div class="tree-empty">
                <p class="tree-empty-heading">No feeds yet.</p>
                <button type="button" onClick={() => discover()}>
                  Add your first feed
                </button>
                <p>
                  Moving from another reader?{" "}
                  <AppLink href="/options#import-opml">
                    Import an OPML file
                  </AppLink>
                  .
                </p>
              </div>
            }
          >
            <Show when={feedFilterBox.get()}>
              <input
                aria-label="Filter feeds"
                class="tree-filter"
                disabled={Boolean(failedWithNoTree())}
                placeholder="Filter feeds"
                type="search"
                value={treeFilter()}
                onInput={(event) => setTreeFilter(event.currentTarget.value)}
              />
            </Show>
            <Show when={failedWithNoTree()}>
              {(failure: () => { details: Details; message: string }) => (
                <FailingFeedPanel
                  admin={isAdmin()}
                  details={failure().details}
                  layout="block"
                  role="alert"
                  onRetry={() => void refreshCurrentView()}
                >
                  <p>{failure().message}</p>
                </FailingFeedPanel>
              )}
            </Show>
            <Show
              when={
                !treeFailed() && treeFilter().trim() && !visibleTree().length
              }
            >
              <div class="article-list-empty" role="status">
                <p>No feeds match that.</p>
              </div>
            </Show>
            <ul aria-label="Feeds" class="tree" role="tree">
              <ForEachNode each={visibleTree()}>
                {(node) => <TreeItem node={node()} rows={rows} />}
              </ForEachNode>
            </ul>
          </Show>
        </Show>
      </aside>
    );
  }

  function ArticlesPane() {
    const groups = createMemo(() => {
      const boundaries = generateBoundaryDates();
      return list
        .rows()
        .map((row) => getDateGroup(boundaries, new Date(row.publishedAt)));
    });
    const failing = () => {
      const node = selectedNode();
      return node?.type === "source" ? node.failing : undefined;
    };
    const failingCause = () => {
      const state = failing();
      return state ? classifyFetchFailure(state.reason) : undefined;
    };
    const failingDetails = () => {
      const state = failing();
      return state
        ? { reason: state.reason, status: failingCause()?.status }
        : undefined;
    };
    const failingNotice = () => {
      const state = failing();
      return state?.lastSuccess &&
        list.rows().length > 0 &&
        !activeSearch() &&
        Date.now() - Date.parse(state.lastSuccess) > dayMs
        ? state.lastSuccess
        : undefined;
    };
    const emptyState = () =>
      emptyListState({
        failed: listFailed(),
        feedsFailed: Boolean(treeFailed()),
        loading: list.loading(),
        rows: list.rows().length,
        searching: Boolean(activeSearch()),
        selected: selectedNode(),
        signedIn: authenticated(),
      });
    const emptyMessage = () => {
      const state = emptyState();
      return state && emptyMessages[state];
    };
    const editFeed = () =>
      failingCause()?.editable ? () => void showProperties() : undefined;
    const failingName = () => selectedNode()?.name ?? "This feed";
    return (
      <section
        aria-label="Articles"
        class={[
          "dashboard-pane articles-pane",
          { "focused-pane": pane() === "articles" },
        ]}
      >
        <div class="toolbar">
          <BackButton />
          <ToolbarButton
            icon={selectAllRaw}
            label="select all"
            title="Select all"
            disabled={list.rows().length === 0}
            onClick={() => {
              selectAll();
              if (list.rows().length) focusArticleAt(0, { scroll: false });
            }}
          />
          <ToolbarButton
            icon={allSelectedRead() ? dotCircleRaw : checkCircleRaw}
            label={allSelectedRead() ? "Mark unread" : "Mark read"}
            title={allSelectedRead() ? "Mark unread" : "Mark read"}
            disabled={!selectedIndexes().size}
            onClick={() => setSelectedRead(!allSelectedRead())}
          />
          <span aria-hidden="true" class="toolbar-separator" />
          <ToolbarButton
            icon={removeRaw}
            label="delete articles"
            title="Delete selected"
            text="Delete"
            disabled={selectedIndexes().size === 0}
            onClick={removeSelected}
          />
          <span aria-hidden="true" class="toolbar-separator" />
          <ToolbarButton
            icon={refreshRaw}
            label="refresh"
            title="Refresh"
            onClick={() => void refreshCurrentView()}
          />
          <span />
          <label class="article-filter-field">
            <span class="article-filter-label">Show</span>
            <select
              class="article-filter"
              disabled={feedsMissing() || isEmptyFolder(selectedNode())}
              value={articleFilter()}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (isArticleFilter(next)) changeArticleFilter(next);
              }}
            >
              <option value="unread">Unread</option>
              <option value="all">All</option>
              <option value="read">Read</option>
            </select>
          </label>
          <OptionsButton class="only-mobile" />
        </div>
        <Show when={selectedNode()}>
          {(node) => <h2 class="pane-title">{node().name}</h2>}
        </Show>
        <Show when={articleSearchBox.get()}>
          <form
            class="article-search-field"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              void runSearch(searchTerms());
            }}
          >
            <input
              aria-label="Search articles"
              class="article-search"
              disabled={
                feedsMissing() ||
                (Boolean(selectedNode()) &&
                  !list.loading() &&
                  !list.rows().length &&
                  !activeSearch())
              }
              placeholder="Search articles"
              type="search"
              value={searchTerms()}
              onInput={(event) => {
                setSearchTerms(event.currentTarget.value);
                if (!event.currentTarget.value.trim()) void exitSearch();
              }}
            />
          </form>
        </Show>
        <Show when={failingNotice()}>
          {(lastSuccess) => (
            <FailingFeedPanel
              admin={isAdmin()}
              details={failingDetails()}
              layout="notice"
              retry={retryState()}
              onEdit={editFeed()}
              onRetry={() => void retrySelectedSource()}
            >
              <p>
                Not updated since {formatDay(lastSuccess())}.{" "}
                {failingCause()?.sentence}
              </p>
            </FailingFeedPanel>
          )}
        </Show>
        <div
          aria-busy={list.loading() ? "true" : "false"}
          aria-label="Articles"
          aria-multiselectable="true"
          class="article-list"
          ref={articleListElement}
          role="listbox"
          onKeyDown={handleArticleKeys}
          onScroll={(event) => {
            void loadMoreArticles(event.currentTarget);
            recordListScroll(event.currentTarget.scrollTop);
          }}
        >
          <Show
            when={!(list.loading() || (treeLoading() && !selectedNode()))}
            fallback={
              <div
                class="article-list skeleton"
                aria-hidden="true"
                ref={shimmerSoon}
              >
                <div class="date-group" />
                <For each={[...Array(30).keys()]}>
                  {(index) => (
                    <div class="article">
                      <span class="title skeleton-text">
                        {
                          ARTICLE_SKELETON_TITLES[
                            index % ARTICLE_SKELETON_TITLES.length
                          ]
                        }
                      </span>
                      <span class="details">
                        <span class="skeleton-text">Jane Doe</span>
                        <time class="skeleton-text">Jan 1</time>
                      </span>
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <For each={list.rows()}>
              {(article, index) => (
                <>
                  <Show when={groups()[index()] !== groups()[index() - 1]}>
                    <div aria-hidden="true" class="date-group">
                      {groups()[index()]}
                    </div>
                  </Show>
                  <a
                    class={[
                      "article",
                      {
                        active: isFocused(index()),
                        read: article.read,
                        selected: isSelected(index()),
                      },
                    ]}
                    data-index={index()}
                    href={article.url}
                    onPointerDown={(event) =>
                      fetches.press(event, article.id, reader.opened()?.id)
                    }
                    onPointerCancel={() => fetches.cancelPress()}
                    onPointerEnter={() =>
                      fetches.hover(article.id, reader.opened()?.id)
                    }
                    onPointerLeave={() => fetches.leave()}
                    onClick={(event) => {
                      event.preventDefault();
                      selectArticle(index(), event);
                      focusPane("reader");
                    }}
                    role="option"
                    tabindex={isFocused(index()) ? 0 : -1}
                    aria-selected={isSelected(index()) ? "true" : "false"}
                  >
                    <span class="title">{article.title}</span>
                    <span class="details">
                      <span>{article.author}</span>
                      <time
                        datetime={article.publishedAt || undefined}
                        title={formatDate(article.publishedAt)}
                      >
                        {formatRowDate(article.publishedAt)}
                      </time>
                    </span>
                  </a>
                </>
              )}
            </For>
          </Show>
        </div>
        <Switch>
          <Match when={emptyState() === "failing" && failing()}>
            {(state) => (
              <FailingFeedPanel
                admin={isAdmin()}
                details={failingDetails()}
                layout="block"
                retry={retryState()}
                role="status"
                onEdit={editFeed()}
                onRetry={() => void retrySelectedSource()}
              >
                <p>
                  {state().lastSuccess
                    ? `${failingName()} hasn't updated since ${formatDay(state().lastSuccess)}.`
                    : `${failingName()} isn't updating.`}
                </p>
                <p class="article-list-failing-reason">
                  {failingCause()?.sentence}
                </p>
              </FailingFeedPanel>
            )}
          </Match>
          <Match when={emptyState() === "emptyFolder"}>
            <div class="article-list-empty article-list-prompt" role="status">
              <p>This folder is empty. Add a feed or move one here.</p>
              <div class="form-actions">
                <button
                  class="button-primary"
                  type="button"
                  onClick={() => discover(selectedNode()?.uid)}
                >
                  Add feed
                </button>
              </div>
            </div>
          </Match>
          <Match when={emptyMessage()}>
            {(message) => (
              <div class="article-list-empty" role="status">
                <p>{message()}</p>
              </div>
            )}
          </Match>
        </Switch>
      </section>
    );
  }

  function ReaderPane() {
    return (
      <article
        aria-label="Reader"
        class={[
          "dashboard-pane reader-pane",
          { "focused-pane": pane() === "reader" },
        ]}
        onKeyDown={handleReaderKeys}
        ref={readerPaneElement}
        tabindex={-1}
      >
        <div class="toolbar">
          <BackButton />
          <ToolbarButton
            icon={removeRaw}
            label="delete article"
            title="Delete article"
            text="Delete"
            disabled={!selected()}
            onClick={removeSelected}
          />
          <ToolbarButton
            icon={shareRaw}
            label="share article"
            title="Share"
            disabled={!selected()}
            onClick={() => void shareSelected()}
          />
          <span />
          <Show when={reader.available()}>
            <select
              aria-label="Article display mode"
              value={reader.mode()}
              onChange={(event) => {
                const value = event.currentTarget.value;
                reader.setMode(
                  displayModes.find((option) => option.mode === value)?.mode ??
                    "FEED",
                );
                flush();
                selectRows(new Set(selectedIndexes()));
              }}
            >
              <For each={displayModes}>
                {(option: (typeof displayModes)[number]) => (
                  <option value={option.mode} title={option.title}>
                    {option.label}
                  </option>
                )}
              </For>
            </select>
          </Show>
          <OptionsButton />
        </div>
        <div
          class={[
            "reader",
            { skeleton: reader.loading() && !reader.displayed() },
          ]}
          ref={readerElement}
          onScroll={(event) => recordReaderScroll(event.currentTarget)}
        >
          <Show
            when={reader.displayed()}
            fallback={
              <Show
                when={reader.loading()}
                fallback={
                  <Show
                    when={selected()}
                    fallback={
                      <p class="empty-pane">
                        {treeFailed()
                          ? "Nothing to read until the feeds load."
                          : feedsPending()
                            ? "Loading…"
                            : "Select an article to read."}
                      </p>
                    }
                  >
                    <p>Reader content unavailable.</p>
                  </Show>
                }
              >
                <h1 class="skeleton-text" aria-hidden="true" ref={shimmerSoon}>
                  An Example Article Headline
                </h1>
                <For each={READER_SKELETON_PARAGRAPHS}>
                  {(paragraph) => (
                    <p
                      class="skeleton-text"
                      aria-hidden="true"
                      ref={shimmerSoon}
                    >
                      {paragraph}
                    </p>
                  )}
                </For>
              </Show>
            }
          >
            {(item) => (
              <>
                <ReaderHeader
                  author={item().article.author}
                  feed={sourceNames().get(String(item().article.sourceId))}
                  publishedAt={item().article.publishedAt}
                  title={item().article.title}
                  url={item().article.url}
                />
                <Enclosures
                  article={item().article}
                  body={item().content.content}
                />
                {item().content.kind === "html" ? (
                  <ArticleMarkup html={item().content.content} />
                ) : (
                  <div class="reader-plain">{item().content.content}</div>
                )}
              </>
            )}
          </Show>
        </div>
      </article>
    );
  }

  return (
    <main class="dashboard">
      <h1 class="sr-only">FeedFathom</h1>
      <div aria-live="polite" class="sr-only" role="status">
        {liveText()}
      </div>
      <Show when={contextMenu()}>
        {(menu) => (
          <ContextMenu
            items={menu().items}
            x={menu().x}
            y={menu().y}
            onClose={() => setContextMenu(undefined)}
          />
        )}
      </Show>
      <Show when={problem()}>
        {(shown: () => { details?: Details; message: string }) => (
          <div class="dashboard-alert" role="alert">
            <p>{shown().message}</p>
            <Show when={shown().details}>
              {(details) => <FailureDetails admin={isAdmin()} {...details()} />}
            </Show>
            <button type="button" onClick={() => void refreshCurrentView()}>
              Retry
            </button>
          </div>
        )}
      </Show>
      <Show when={newArticles.arrived() > 0}>
        <div class="update-banner" role="status">
          <span>
            {newArticles.arrived()} new article
            {newArticles.arrived() === 1 ? "" : "s"}.
          </span>
          <button type="button" onClick={() => void refreshCurrentView()}>
            Refresh
          </button>
        </div>
      </Show>
      <Show when={!showDiscovery() || !authenticated()}>
        <SourcesPane />
        <ArticlesPane />
        <ReaderPane />
      </Show>
      <Show when={showDiscovery() && authenticated()}>
        <FeedDiscovery
          admin={isAdmin()}
          editing={editedSource()}
          initialFeedUrl={preview()?.feedUrl}
          initialFolder={discoveryFolder()}
          initialNewsletter={preview()?.newsletter === true}
          mailDomain={session()?.mailDomain}
          close={() => {
            const wasEditing = editingSource() !== undefined;
            void leaveDiscovery();
            if (!preview())
              queueMicrotask(() =>
                (wasEditing ? propertiesButton : addSourceButton)?.focus(),
              );
          }}
          saved={async (sourceId) => {
            const wasEditing = editingSource() !== undefined;
            await leaveDiscovery();
            const savedNode = findNode(
              await loadTree(),
              "source",
              sourceId.toString(),
            );
            if (!savedNode) return;
            await select(savedNode);
            if (wasEditing || list.rows().length > 0) return;
            cancelSubscribeWait?.();
            cancelSubscribeWait = refreshWaiter.wait(sourceId, 15_000, () => {
              cancelSubscribeWait = undefined;
              if (
                disposed ||
                selectedNode()?.uid !== savedNode.uid ||
                list.rows().length > 0
              )
                return;
              void loadTree().then((nextTree) => {
                if (disposed || selectedNode()?.uid !== savedNode.uid) return;
                const latest = findNode(nextTree, "source", savedNode.uid);
                if (latest) void select(latest);
              });
            });
          }}
        />
      </Show>
    </main>
  );
}

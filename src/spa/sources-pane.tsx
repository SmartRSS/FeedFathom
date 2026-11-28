import {
  createMemo,
  createProjection,
  createSignal,
  For,
  Show,
  type Accessor,
} from "solid-js";
import type { TreeNode } from "#shared/contracts/responses.ts";
import type { failureDetails } from "./api.ts";
import { FailingFeedPanel } from "./failure-details.tsx";
import { treeNodeKey, treeTabStopKey, type ListNode } from "./feed-tree.ts";
import { ToolbarButton } from "./page-toolbar.tsx";
import { feedFilterBox } from "./preferences.ts";
import { ForEachNode, TreeItem } from "./tree-item.tsx";
import addFolderRaw from "./assets/icons/Document/folder-add-fill.svg?raw";
import addRaw from "./assets/icons/System/add-box-fill.svg?raw";
import editRaw from "./assets/icons/System/pencil-fill.svg?raw";
import removeRaw from "./assets/icons/System/delete-bin-7-fill.svg?raw";
import settingsRaw from "./assets/icons/System/settings-5-fill.svg?raw";

const TREE_SKELETON_NAMES = [
  "Example Feed Name",
  "A Longer Podcast Title",
  "Short Blog",
  "Weekly Newsletter Digest",
];

export type FeedsFailure = {
  details: ReturnType<typeof failureDetails>;
  message: string;
};

const keyList = (key: string | undefined) => (key === undefined ? [] : [key]);

export function createFlags(active: Accessor<readonly (number | string)[]>) {
  const flags = createProjection<Record<string, boolean>>((draft) => {
    const next = new Set(active().map(String));
    for (const key of Object.keys(draft)) if (!next.has(key)) delete draft[key];
    for (const key of next) draft[key] = true;
  }, {});
  return (key: number | string) => flags[String(key)] === true;
}

export function SourcesPane(props: {
  addSourceRef(element: HTMLButtonElement): void;
  admin: boolean;
  contextKey: string | undefined;
  editable: boolean;
  failure: FeedsFailure | undefined;
  filter: string;
  focused: boolean;
  loading: boolean;
  onAddFolder(): void;
  onAddSource(): void;
  onContext(x: number, y: number, node: ListNode): void;
  onDelete(): void;
  onFilter(filter: string): void;
  onImport(): void;
  onOptions(): void;
  onProperties(): void;
  onRetry(): void;
  onSelect(node: ListNode): void;
  propertiesRef(element: HTMLButtonElement): void;
  ref(element: HTMLElement): void;
  selected: ListNode | undefined;
  tree: TreeNode[];
  visibleTree: ListNode[];
}) {
  const [focusedKey, setFocusedKey] = createSignal<string>();
  const tabStop = createMemo(() =>
    treeTabStopKey(props.visibleTree, focusedKey()),
  );
  const isSelectedKey = createFlags(() =>
    keyList(props.selected && treeNodeKey(props.selected)),
  );
  const isFocusedKey = createFlags(() => keyList(tabStop()));
  const isContextKey = createFlags(() => keyList(props.contextKey));
  const failedWithNoTree = () =>
    props.failure && !props.tree.length ? props.failure : undefined;
  return (
    <aside
      aria-label="Feeds"
      class={["dashboard-pane sources-pane", { "focused-pane": props.focused }]}
      ref={props.ref}
    >
      <div class="toolbar">
        <ToolbarButton
          icon={addRaw}
          label="add source"
          title="Add feed"
          ref={props.addSourceRef}
          onClick={() => props.onAddSource()}
        />
        <ToolbarButton
          icon={addFolderRaw}
          label="add folder"
          title="Add folder"
          onClick={() => props.onAddFolder()}
        />
        <ToolbarButton
          icon={editRaw}
          label="source properties"
          title="Edit"
          disabled={!props.editable}
          ref={props.propertiesRef}
          onClick={() => props.onProperties()}
        />
        <ToolbarButton
          icon={removeRaw}
          label="delete source"
          title="Delete"
          disabled={!props.editable}
          onClick={() => props.onDelete()}
        />
        <span />
        <ToolbarButton
          class="only-mobile"
          icon={settingsRaw}
          label="options"
          title="Options"
          onClick={() => props.onOptions()}
        />
      </div>
      <Show
        when={!props.loading}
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
            <ul class="tree skeleton" aria-hidden="true">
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
          when={props.tree.length > 0 || props.failure}
          fallback={
            <div class="tree-empty">
              <p class="tree-empty-heading">No feeds yet.</p>
              <button type="button" onClick={() => props.onAddSource()}>
                Add your first feed
              </button>
              <p>
                Moving from another reader?{" "}
                <a
                  href="/options#import-opml"
                  onClick={(event) => {
                    event.preventDefault();
                    props.onImport();
                  }}
                >
                  Import an OPML file
                </a>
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
              value={props.filter}
              onInput={(event) => props.onFilter(event.currentTarget.value)}
            />
          </Show>
          <Show when={failedWithNoTree()}>
            {(failure) => (
              <FailingFeedPanel
                admin={props.admin}
                details={failure().details}
                layout="block"
                role="alert"
                onRetry={props.onRetry}
              >
                <p>{failure().message}</p>
              </FailingFeedPanel>
            )}
          </Show>
          <Show
            when={
              !props.failure && props.filter.trim() && !props.visibleTree.length
            }
          >
            <div class="article-list-empty" role="status">
              <p>No feeds match that.</p>
            </div>
          </Show>
          <ul aria-label="Feeds" class="tree" role="tree">
            <ForEachNode each={props.visibleTree}>
              {(node) => (
                <TreeItem
                  isContext={isContextKey}
                  isFocused={isFocusedKey}
                  isSelected={isSelectedKey}
                  node={node()}
                  onContext={props.onContext}
                  onFocus={(item) => setFocusedKey(treeNodeKey(item))}
                  select={props.onSelect}
                />
              )}
            </ForEachNode>
          </ul>
        </Show>
      </Show>
    </aside>
  );
}

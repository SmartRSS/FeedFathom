import { createSignal } from "solid-js";
import { accountMismatchStatus } from "#shared/contracts/headers.ts";
import { ApiError, isUnauthorizedError } from "./api.ts";
import {
  isDiscoveryEntry,
  parseDashboardPane,
  previousPath,
  switchPane,
  withDashboardPane,
  withDiscovery,
  type DashboardPane,
  type PaneSwitchHost,
} from "./panes.ts";
import { loginPath, resolveRoute, showsPanes } from "./routes.ts";

export const currentPath = () => location.pathname + location.search;
export const backPane = () => history.back();

const [path, setPath] = createSignal(currentPath());
const [pane, setPane] = createSignal<DashboardPane>("sources");
const [discovery, setDiscovery] = createSignal(false);
export { discovery, pane, path };
export const route = () => resolveRoute(path());

if (showsPanes(route()))
  history.replaceState(
    withDiscovery(withDashboardPane(history.state, "sources"), false),
    "",
  );

const paneSwitchHost: PaneSwitchHost = {
  matches: (query) => matchMedia(query).matches,
  startViewTransition:
    "startViewTransition" in document
      ? (update) => {
          const transition = document.startViewTransition(update);
          transition.ready.catch(() => {});
          return transition;
        }
      : undefined,
};

export function navigate(to: string) {
  if (!showsPanes(route()) && to === previousPath(history.state)) {
    history.back();
    return;
  }
  const nextPane = showsPanes(resolveRoute(to)) ? "sources" : undefined;
  const state = { feedFathomFrom: currentPath() };
  history.pushState(
    nextPane ? withDashboardPane(state, nextPane) : state,
    "",
    to,
  );
  setPath(to);
  setPane(nextPane ?? "sources");
  setDiscovery(false);
}

export function handleUnauthorized(cause: unknown) {
  if (cause instanceof ApiError && cause.status === accountMismatchStatus) {
    location.reload();
    return true;
  }
  if (!isUnauthorizedError(cause)) return false;
  navigate(loginPath(currentPath()));
  return true;
}

let paneShown: Promise<void> | undefined;
function showPane(update: () => void, browserAnimated?: boolean) {
  const shown = switchPane(update, paneSwitchHost, browserAnimated);
  paneShown = shown;
  void shown?.then(() => {
    if (paneShown === shown) paneShown = undefined;
  });
}

export function whenPaneShown(run: () => void) {
  if (paneShown) void paneShown.then(run);
  else queueMicrotask(run);
}

export function focusPane(next: DashboardPane) {
  if (next === (parseDashboardPane(history.state) ?? pane())) return;
  history.pushState(withDashboardPane(history.state, next), "");
  showPane(() => setPane(next));
}

export function openDiscovery() {
  if (isDiscoveryEntry(history.state)) return;
  if ((parseDashboardPane(history.state) ?? pane()) !== "sources")
    showPane(() => setPane("sources"));
  history.pushState(
    withDiscovery(withDashboardPane(history.state, "sources"), true),
    "",
  );
  setDiscovery(true);
}

let leavingDiscovery: (() => void) | undefined;
export function closeDiscovery() {
  setDiscovery(false);
  if (!isDiscoveryEntry(history.state)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    leavingDiscovery = resolve;
    history.back();
  });
}

window.addEventListener("popstate", (event) => {
  const inDiscovery = isDiscoveryEntry(event.state);
  if (leavingDiscovery) {
    if (inDiscovery) {
      history.back();
      return;
    }
    leavingDiscovery();
    leavingDiscovery = undefined;
  }
  showPane(() => {
    setPath(currentPath());
    setPane(parseDashboardPane(event.state) ?? "sources");
    setDiscovery(inDiscovery);
  }, event.hasUAVisualTransition);
});

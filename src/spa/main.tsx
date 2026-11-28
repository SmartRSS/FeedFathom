import {
  createEffect,
  createSignal,
  Errored,
  lazy,
  Loading,
  Match,
  Show,
  Switch,
} from "solid-js";
import { render } from "@solidjs/web";
import { showsPanes, type Route } from "./routes.ts";
import { path, route } from "./shell.ts";
import { Dashboard } from "./dashboard.tsx";
import { AppLink } from "./page-toolbar.tsx";
import { DialogHost, isDialogOpen } from "./dialog.tsx";
import { installDeleteTrace } from "./delete-trace.ts";
import {
  density,
  mobileListAnchor,
  readerText,
  readerWidth,
  resolvedTheme,
  unreadBadge,
} from "./preferences.ts";
import { unreadTotal } from "./news-signal.ts";
import { reloadForUpdate } from "./reading-session.ts";
import { isWorkerMessage } from "./sw-protocol.ts";
import "./style.css";

const Activate = lazy(async () => ({
  default: (await import("./account-flows.tsx")).Activate,
}));
const Login = lazy(async () => ({
  default: (await import("./account-flows.tsx")).Login,
}));
const PasswordReset = lazy(async () => ({
  default: (await import("./account-flows.tsx")).PasswordReset,
}));
const PasswordResetConfirm = lazy(async () => ({
  default: (await import("./account-flows.tsx")).PasswordResetConfirm,
}));
const Register = lazy(async () => ({
  default: (await import("./account-flows.tsx")).Register,
}));
const Admin = lazy(async () => ({
  default: (await import("./admin.tsx")).Admin,
}));
const Options = lazy(async () => ({
  default: (await import("./options.tsx")).Options,
}));

const ROUTE_TITLES: Record<Route["name"], string> = {
  activate: "Account activation",
  admin: "Admin",
  dashboard: "FeedFathom",
  login: "Login",
  notFound: "Page not found",
  options: "Options",
  passwordReset: "Reset password",
  passwordResetConfirm: "Reset password",
  preview: "Discover feed",
  register: "Register",
};

window.addEventListener(
  "keydown",
  (event) => {
    if (!["Alt", "Control", "Meta", "Shift"].includes(event.key))
      document.documentElement.dataset["input"] = "keyboard";
  },
  { capture: true },
);
window.addEventListener(
  "pointerdown",
  () => {
    document.documentElement.dataset["input"] = "pointer";
  },
  { capture: true },
);

const [offlineChangeLost, setOfflineChangeLost] = createSignal(false);

function App() {
  const { dataset } = document.documentElement;
  const datasetPreferences: [string, () => boolean | string][] = [
    ["theme", resolvedTheme],
    ["readerText", readerText.get],
    ["density", density.get],
    ["readerWidth", readerWidth.get],
    ["mobileListAnchor", mobileListAnchor.get],
  ];
  for (const [key, read] of datasetPreferences)
    createEffect(read, (value) => {
      dataset[key] = String(value);
    });

  createEffect(
    () => {
      const title = ROUTE_TITLES[route().name];
      const base = title === "FeedFathom" ? title : `${title} · FeedFathom`;
      const badge =
        unreadBadge.get() && unreadTotal() > 0 ? `(${unreadTotal()}) ` : "";
      return `${badge}${base}`;
    },
    (title) => {
      document.title = title;
    },
  );

  createEffect(
    path,
    () => {
      queueMicrotask(() => {
        const main = document.querySelector("main");
        if (!main) return;
        main.tabIndex = -1;
        main.focus();
      });
    },
    { defer: true },
  );

  createEffect(
    () => route().name,
    (name) => {
      if (name !== "options") window.scrollTo(0, 0);
      dataset["route"] = name;
    },
  );

  return (
    <>
      <AppLink class="skip-link" href="/options">
        Skip to accessibility settings
      </AppLink>
      <DialogHost />
      <Show when={offlineChangeLost()}>
        <div class="app-alert" role="alert">
          <p>
            A change made while offline could not be applied and was discarded.
            Reload to see the current state.
          </p>
          <button
            class="button-primary"
            type="button"
            onClick={() => location.reload()}
          >
            Reload
          </button>
        </div>
      </Show>
      <Errored
        fallback={
          <main>
            <p>This page could not load. Check your connection.</p>
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </main>
        }
      >
        <Loading>
          <Show when={routeNamed("login")} fallback={<Router />}>
            {(login) => <Login next={login().next} />}
          </Show>
        </Loading>
      </Errored>
    </>
  );
}

const isNamed = <N extends Route["name"]>(
  current: Route,
  name: N,
): current is Extract<Route, { name: N }> => current.name === name;

function routeNamed<N extends Route["name"]>(name: N) {
  const current = route();
  return isNamed(current, name) ? current : undefined;
}

function Router() {
  return (
    <Show
      when={showsPanes(route())}
      fallback={
        <Switch>
          <Match when={routeNamed("register")}>
            {(register) => <Register next={register().next} />}
          </Match>
          <Match when={routeNamed("activate")}>
            {(activate) => <Activate token={activate().token} />}
          </Match>
          <Match when={route().name === "passwordReset"}>
            <PasswordReset />
          </Match>
          <Match when={routeNamed("passwordResetConfirm")}>
            {(reset) => <PasswordResetConfirm token={reset().token} />}
          </Match>
          <Match when={route().name === "options"}>
            <Options />
          </Match>
          <Match when={route().name === "notFound"}>
            <main>
              <section class="account-result">
                <h1>Page not found</h1>
                <p>There is nothing at this address.</p>
                <AppLink href="/">Home</AppLink>
              </section>
            </main>
          </Match>
          <Match when={route().name === "admin"}>
            <Admin />
          </Match>
        </Switch>
      }
    >
      <Dashboard />
    </Show>
  );
}

if ("serviceWorker" in navigator) {
  const builtWorkerPath: string | undefined = import.meta.env[
    "VITE_SW_FILENAME"
  ];
  const workerPath = builtWorkerPath ?? "/sw.ts";
  let updatePending = false;
  const markUpdatePending = () => {
    updatePending = true;
  };
  const editedFields = new Set<Element>();
  document.addEventListener("input", (event) => {
    if (event.target instanceof Element && event.target.closest("form"))
      editedFields.add(event.target);
  });
  document.addEventListener(
    "submit",
    (event) => {
      for (const field of editedFields)
        if (event.target instanceof Node && event.target.contains(field))
          editedFields.delete(field);
    },
    true,
  );
  const hasUnsavedInput = () =>
    isDialogOpen() || [...editedFields].some((field) => field.isConnected);
  document.addEventListener("visibilitychange", () => {
    if (updatePending && document.hidden && !hasUnsavedInput())
      reloadForUpdate();
  });
  const controllerUrl = navigator.serviceWorker.controller?.scriptURL;
  if (controllerUrl && new URL(controllerUrl).pathname === workerPath)
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      markUpdatePending,
    );
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (!isWorkerMessage(event.data)) return;
    switch (event.data.type) {
      case "shell-updated":
        markUpdatePending();
        break;
      case "queued-mutation-failed":
        setOfflineChangeLost(true);
        break;
    }
  });
  void navigator.serviceWorker.register(workerPath, {
    type: builtWorkerPath ? "classic" : "module",
  });
}

installDeleteTrace();
render(() => <App />, document.querySelector("#app")!);

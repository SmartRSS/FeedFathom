import {
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { shortcutHelp } from "./keyboard-shortcuts.ts";

export const isDialogOpen = () =>
  document.querySelector("dialog[open]") !== null;

type DialogRequest = {
  confirmLabel: string;
  danger: boolean;
  initial: string;
  kind: "confirm" | "help" | "prompt";
  resolve(value: boolean | string | null): void;
  text: string;
  title: string;
};

function Shortcuts() {
  return (
    <dl class="app-dialog-shortcuts">
      <For each={shortcutHelp}>
        {([groups, description]) => (
          <div>
            <dt>
              <For each={groups}>
                {(keys, groupIndex) => (
                  <>
                    {groupIndex() > 0 ? " or " : ""}
                    <For each={keys}>
                      {(key, keyIndex) => (
                        <>
                          {keyIndex() > 0 ? " + " : ""}
                          <kbd>{key}</kbd>
                        </>
                      )}
                    </For>
                  </>
                )}
              </For>
            </dt>
            <dd>{description}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}

const [request, setRequest] = createSignal<DialogRequest>();

const cancelValue = (current: DialogRequest) =>
  current.kind === "prompt" ? null : false;

function show(next: DialogRequest) {
  const pending = request();
  pending?.resolve(cancelValue(pending));
  setRequest(next);
}

export function confirmDialog(
  title: string,
  message: string,
  options: { confirmLabel: string; danger?: boolean },
): Promise<boolean> {
  return new Promise((resolve) =>
    show({
      confirmLabel: options.confirmLabel,
      danger: options.danger ?? false,
      initial: "",
      kind: "confirm",
      resolve: (value) => resolve(value === true),
      text: message,
      title,
    }),
  );
}

export function promptDialog(
  title: string,
  label: string,
  options: { confirmLabel: string; initial?: string },
): Promise<string | null> {
  return new Promise((resolve) =>
    show({
      confirmLabel: options.confirmLabel,
      danger: false,
      initial: options.initial ?? "",
      kind: "prompt",
      resolve: (value) => resolve(typeof value === "string" ? value : null),
      text: label,
      title,
    }),
  );
}

export function helpDialog(): Promise<void> {
  return new Promise((resolve) =>
    show({
      confirmLabel: "Close",
      danger: false,
      initial: "",
      kind: "help",
      resolve: () => resolve(),
      text: "",
      title: "Keyboard shortcuts",
    }),
  );
}

export function DialogHost() {
  let dialogRef: HTMLDialogElement | undefined;
  let inputRef: HTMLInputElement | undefined;
  let confirmRef: HTMLButtonElement | undefined;
  let invoker: Element | null = null;

  const restoreFocus = () => {
    if (invoker instanceof HTMLElement) invoker.focus();
    invoker = null;
  };

  createEffect(request, (current) => {
    if (!current) return;
    if (!dialogRef?.open) invoker = document.activeElement;
    queueMicrotask(() => {
      if (!dialogRef?.open) dialogRef?.showModal();
      if (current.kind === "prompt") inputRef?.select();
      else confirmRef?.focus();
    });
  });
  onCleanup(() => {
    const current = request();
    if (!current) return;
    current.resolve(cancelValue(current));
    setRequest(undefined);
    dialogRef?.close();
  });

  const finish = (value: boolean | string | null) => {
    const current = request();
    if (!current) return;
    current.resolve(value);
    setRequest(undefined);
    dialogRef?.close();
    restoreFocus();
  };

  const cancel = () => {
    const current = request();
    if (current) finish(cancelValue(current));
  };

  return (
    <Show when={request()}>
      {(current) => (
        <dialog
          class={[
            "app-dialog",
            {
              "app-dialog-message": current().kind !== "prompt",
              "app-dialog-wide": current().kind === "help",
            },
          ]}
          aria-describedby={
            current().kind === "confirm" ? "app-dialog-prompt" : undefined
          }
          aria-labelledby="app-dialog-title"
          onCancel={(event) => {
            event.preventDefault();
            cancel();
          }}
          onClick={(event) => {
            if (event.target === dialogRef) cancel();
          }}
          onClose={() => {
            if (!dialogRef?.open) cancel();
          }}
          ref={dialogRef}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (current().kind === "prompt") finish(inputRef?.value ?? "");
              else if (current().kind === "confirm") finish(true);
              else cancel();
            }}
          >
            <h2 class="app-dialog-title" id="app-dialog-title">
              {current().title}
            </h2>
            <button
              aria-label="Close"
              class="app-dialog-close"
              tabindex={-1}
              type="button"
              onClick={cancel}
            >
              ×
            </button>
            <Switch fallback={<p id="app-dialog-prompt">{current().text}</p>}>
              <Match when={current().kind === "help"}>
                <Shortcuts />
              </Match>
              <Match when={current().kind === "prompt"}>
                <label>
                  <span id="app-dialog-prompt">{current().text}</span>
                  <input
                    autofocus
                    ref={inputRef}
                    type="text"
                    value={current().initial}
                  />
                </label>
              </Match>
            </Switch>
            <div class="app-dialog-actions">
              <Show when={current().kind !== "help"}>
                <button type="button" onClick={cancel}>
                  Cancel
                </button>
              </Show>
              <button
                class={{
                  "app-dialog-danger": current().danger,
                  "button-primary": !current().danger,
                }}
                ref={confirmRef}
                type="submit"
              >
                {current().confirmLabel}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </Show>
  );
}

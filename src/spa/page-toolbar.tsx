import type { Element } from "solid-js";
import { Icon } from "./icon.tsx";
import { backPane, navigate } from "./shell.ts";
import backRaw from "./assets/icons/Arrows/arrow-left-fill.svg?raw";
import settingsRaw from "./assets/icons/System/settings-5-fill.svg?raw";

export function AppLink(props: {
  children: Element;
  class?: string;
  href: string;
}) {
  return (
    <a
      class={props.class}
      href={props.href}
      onClick={(event) => {
        event.preventDefault();
        navigate(props.href);
      }}
    >
      {props.children}
    </a>
  );
}

export function PageToolbar(props: { title: string }) {
  return (
    <div class="toolbar page-toolbar">
      <a
        aria-label="Home"
        title="Back to feeds"
        class="toolbar-link"
        href="/"
        onClick={(event) => {
          event.preventDefault();
          navigate("/");
        }}
      >
        <Icon raw={backRaw} />
      </a>
      <h1 class="toolbar-title">{props.title}</h1>
    </div>
  );
}

export function ToolbarButton(props: {
  class?: string | Record<string, boolean> | undefined;
  disabled?: boolean;
  icon: string;
  label: string;
  onClick(event: MouseEvent): void;
  ref?: (element: HTMLButtonElement) => void;
  text?: string;
  title: string;
}) {
  return (
    <button
      aria-label={props.label}
      title={props.title}
      class={props.class}
      disabled={props.disabled}
      ref={(element) => props.ref?.(element)}
      onClick={(event) => props.onClick(event)}
    >
      <Icon raw={props.icon} />
      <span class="toolbar-label">{props.text ?? props.title}</span>
    </button>
  );
}

export function BackButton(props: { always?: boolean; onClick?(): void }) {
  return (
    <ToolbarButton
      class={{ "only-mobile": !props.always }}
      icon={backRaw}
      label="back"
      title="Back"
      onClick={() => (props.onClick ?? backPane)()}
    />
  );
}

export function OptionsButton(props: { class?: string }) {
  return (
    <ToolbarButton
      class={props.class}
      icon={settingsRaw}
      label="options"
      title="Options"
      onClick={() => navigate("/options")}
    />
  );
}

import type { Element } from "solid-js";
import { Icon } from "./icon.tsx";
import backRaw from "./assets/icons/Arrows/arrow-left-fill.svg?raw";

export function AppLink(props: {
  children: Element;
  class?: string;
  href: string;
  navigate(to: string): void;
}) {
  return (
    <a
      class={props.class}
      href={props.href}
      onClick={(event) => {
        event.preventDefault();
        props.navigate(props.href);
      }}
    >
      {props.children}
    </a>
  );
}

export function PageToolbar(props: {
  navigate(to: string): void;
  title: string;
}) {
  return (
    <div class="toolbar page-toolbar">
      <a
        aria-label="Home"
        title="Back to feeds"
        class="toolbar-link"
        href="/"
        onClick={(event) => {
          event.preventDefault();
          props.navigate("/");
        }}
      >
        <Icon raw={backRaw} />
      </a>
      <h1 class="toolbar-title">{props.title}</h1>
    </div>
  );
}

export function ToolbarButton(props: {
  class?: string | Record<string, boolean>;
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

export function BackButton(props: { always?: boolean; backPane(): void }) {
  return (
    <ToolbarButton
      class={{ "only-mobile": !props.always }}
      icon={backRaw}
      label="back"
      title="Back"
      onClick={() => props.backPane()}
    />
  );
}

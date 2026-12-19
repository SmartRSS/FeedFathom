import {
  clearInstance,
  pingInstance,
  readSettings,
  writeSettings,
} from "./settings.ts";
import { canonicalizeInstance } from "./url-helpers.ts";

const rejectionMessage =
  "Enter the full address of your FeedFathom instance, such as " +
  "https://feeds.example.com. Plain http:// is accepted only for localhost.";

const toggles = [
  ["#show-badge", "showBadge"],
  ["#show-openrss", "showOpenRss"],
] as const;

void (async () => {
  const form = document.querySelector("form");
  const instanceInput = document.querySelector("#instance");
  const instanceError = document.querySelector("#instance-error");
  const connectionStatus = document.querySelector("#connection-status");
  const testButton = document.querySelector("#test-connection");
  if (
    !(instanceInput instanceof HTMLInputElement) ||
    !(testButton instanceof HTMLButtonElement) ||
    !form ||
    !instanceError ||
    !connectionStatus
  )
    return;

  let displayedValue = "";
  const showValue = (value: string) => {
    displayedValue = value;
    instanceInput.value = value;
  };
  testButton.addEventListener("click", () => {
    void (async () => {
      const value = instanceInput.value.trim();
      if (value === "") {
        connectionStatus.textContent =
          "Enter an instance address to test first.";
        return;
      }
      const candidate = canonicalizeInstance(value);
      if (!candidate) {
        instanceError.textContent = rejectionMessage;
        return;
      }

      testButton.disabled = true;
      connectionStatus.textContent = "Checking…";
      const reachable = await pingInstance(candidate);
      testButton.disabled = false;
      connectionStatus.textContent = reachable
        ? `Connected to ${candidate}.`
        : `Could not reach ${candidate}. Check the address and that the instance is running.`;
    })();
  });

  instanceInput.addEventListener("change", () => {
    void (async () => {
      instanceError.textContent = "";
      connectionStatus.textContent = "";
      const value = instanceInput.value;
      if (value.trim() === "") {
        await clearInstance();
        showValue("");
        return;
      }

      const canonicalInstance = canonicalizeInstance(value);
      if (!canonicalInstance) {
        instanceError.textContent = rejectionMessage;
        instanceInput.value = displayedValue;
        return;
      }

      await writeSettings({ instance: canonicalInstance });
      showValue(canonicalInstance);
    })();
  });

  const toggleInputs = toggles.flatMap(([selector, key]) => {
    const input = document.querySelector(selector);
    if (!(input instanceof HTMLInputElement)) return [];
    input.addEventListener("change", () => {
      void writeSettings({ [key]: input.checked });
    });
    return [{ input, key }];
  });

  const settings = await readSettings();
  const storedValue = settings.instance ?? "";
  showValue(canonicalizeInstance(storedValue) ?? storedValue);
  for (const { input, key } of toggleInputs) input.checked = settings[key];
  form.hidden = false;
})();

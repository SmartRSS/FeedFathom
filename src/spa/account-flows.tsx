import {
  createSignal,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import {
  successResponse,
  registrationResponse,
  type Registration,
} from "#shared/contracts/responses.ts";
import {
  loginRequest,
  passwordResetConfirmRequest,
  passwordResetRequest,
  registerRequest,
} from "#shared/contracts/requests.ts";
import { passwordResetLifetime } from "#shared/contracts/limits.ts";
import { turnstileOrigin } from "#shared/contracts/turnstile.ts";
import type { Turnstile } from "./turnstile.d.ts";
import { api, forgetAccount, messageOf } from "./api.ts";
import { loginPath, registerPath } from "./routes.ts";
import { PasswordInput } from "./password-input.tsx";
import { type AccountField, accountFieldErrors } from "./account-validation.ts";
import { forgetAccountData } from "./sw-protocol.ts";
import { AppLink } from "./page-toolbar.tsx";
import { navigate } from "./shell.ts";

type FieldErrors = Partial<Record<AccountField, string>>;

function createAccountForm(form: {
  fallback: string;
  send(): Promise<void>;
  values(): FieldErrors;
}) {
  const [message, setMessage] = createSignal("");
  const [errors, setErrors] = createSignal<FieldErrors>({});
  async function submit(
    event: SubmitEvent & { currentTarget: HTMLFormElement },
  ) {
    event.preventDefault();
    setMessage("");
    const found = accountFieldErrors(form.values());
    setErrors(found);
    if (Object.keys(found).length > 0) {
      const element = event.currentTarget;
      queueMicrotask(() =>
        element.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    try {
      await form.send();
    } catch (cause) {
      setMessage(messageOf(cause, form.fallback));
    }
  }
  return { errors, message, setMessage, submit };
}

function FieldError(props: { id: string; message: string | undefined }) {
  return (
    <Show when={props.message}>
      {(message) => (
        <p class="field-error" id={props.id} role="alert">
          {message()}
        </p>
      )}
    </Show>
  );
}

export function Login(props: { next: string }) {
  const [email, setEmail] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [resetEnabled, setResetEnabled] = createSignal(false);
  onSettled(() => void loadResetEnabled());
  async function loadResetEnabled() {
    try {
      setResetEnabled(
        (await api("/register", registrationResponse)).passwordResetEnabled,
      );
    } catch {
      setResetEnabled(false);
    }
  }
  const {
    errors,
    message: error,
    submit,
  } = createAccountForm({
    fallback: "Could not sign in.",
    async send() {
      await api("/login", successResponse, {
        json: { email: email(), password: password() },
        method: "POST",
        request: loginRequest,
      });
      forgetAccount();
      await forgetAccountData(false);
      navigate(props.next);
    },
    values: () => ({ email: email(), password: password() }),
  });
  return (
    <main>
      <form class="account-form" novalidate onSubmit={submit}>
        <h1>FeedFathom</h1>
        <label>
          Email
          <input
            aria-describedby={
              errors().email
                ? "login-email-error"
                : error()
                  ? "login-error"
                  : undefined
            }
            aria-invalid={errors().email || error() ? "true" : undefined}
            type="email"
            value={email()}
            onInput={(event) => setEmail(event.currentTarget.value)}
            required
          />
        </label>
        <FieldError id="login-email-error" message={errors().email} />
        <PasswordInput
          autocomplete="current-password"
          error={errors().password}
          invalidMessageId={error() ? "login-error" : undefined}
          label="Password"
          value={password()}
          onInput={setPassword}
        />
        <Show when={error()}>
          {(message) => (
            <p id="login-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <button class="button-primary">Login</button>
        <Show when={resetEnabled()}>
          <AppLink href="/password-reset">Forgot your password?</AppLink>
        </Show>
        <AppLink href={registerPath(props.next)}>Register instead</AppLink>
      </form>
    </main>
  );
}

export function Register(props: { next: string }) {
  let turnstileContainer!: HTMLDivElement;
  let turnstileScript: HTMLScriptElement | undefined;
  let turnstileLoaded: (() => void) | undefined;
  let turnstileRendered = false;
  let disposed = false;
  const [registration, setRegistration] = createSignal<Registration | null>();
  const [username, setUsername] = createSignal("");
  const [email, setEmail] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [confirm, setConfirm] = createSignal("");
  const [turnstileToken, setTurnstileToken] = createSignal("");
  const [registered, setRegistered] = createSignal(false);

  function renderTurnstile(sitekey: string) {
    const turnstile: Turnstile | undefined = window.turnstile;
    if (disposed || turnstileRendered || !turnstile) return;
    turnstile.render(turnstileContainer, {
      callback: setTurnstileToken,
      "error-callback": () => {
        setTurnstileToken("");
        setMessage("CAPTCHA verification failed. Please try again.");
      },
      "expired-callback": () => setTurnstileToken(""),
      sitekey,
    });
    turnstileRendered = true;
  }

  function loadTurnstile(sitekey: string) {
    if (disposed) return;
    turnstileLoaded = () => renderTurnstile(sitekey);
    turnstileScript =
      document.querySelector<HTMLScriptElement>(
        "#cloudflare-turnstile-script",
      ) ?? undefined;
    const newScript = !turnstileScript;
    if (!turnstileScript) {
      turnstileScript = document.createElement("script");
      turnstileScript.id = "cloudflare-turnstile-script";
      turnstileScript.src = `${turnstileOrigin}/turnstile/v0/api.js?render=explicit`;
      turnstileScript.async = true;
      turnstileScript.defer = true;
    }
    turnstileScript.addEventListener("load", turnstileLoaded);
    if (newScript) document.head.append(turnstileScript);
    turnstileLoaded();
  }

  onSettled(() => void loadRegistration());
  async function loadRegistration() {
    try {
      const info = await api("/register", registrationResponse);
      if (disposed) return;
      setRegistration(info);
      if (info.registrationStatus !== "DISABLED" && info.turnstileSiteKey)
        queueMicrotask(() => loadTurnstile(info.turnstileSiteKey!));
    } catch (cause) {
      if (disposed) return;
      setRegistration(null);
      setMessage(messageOf(cause, "Could not load registration."));
    }
  }
  onCleanup(() => {
    disposed = true;
    if (turnstileLoaded)
      turnstileScript?.removeEventListener("load", turnstileLoaded);
  });

  const { errors, message, setMessage, submit } = createAccountForm({
    fallback: "Could not register.",
    async send() {
      const sitekey = registration()?.turnstileSiteKey;
      if (sitekey && !turnstileToken()) {
        setMessage("Please complete the CAPTCHA before submitting.");
        return;
      }
      await api("/register", successResponse, {
        json: {
          email: email(),
          password: password(),
          passwordConfirm: confirm(),
          username: username(),
          ...(sitekey ? { "cf-turnstile-response": turnstileToken() } : {}),
        },
        method: "POST",
        request: registerRequest,
      });
      setRegistered(true);
    },
    values: () => ({
      confirm: confirm(),
      email: email(),
      password: password(),
      username: username(),
    }),
  });
  return (
    <main>
      <Switch>
        <Match when={registration() === undefined}>
          <p role="status">Loading registration…</p>
        </Match>
        <Match when={registration() === null}>
          <h1>Register</h1>
          <p role="alert">{message()}</p>
          <LoginLink next={props.next} />
        </Match>
        <Match when={registration()?.registrationStatus === "DISABLED"}>
          <h1>Registration unavailable</h1>
          <p>New user registrations are currently not being accepted.</p>
          <LoginLink next={props.next} />
        </Match>
        <Match when={registered()}>
          <section class="account-result">
            <h1>Registration successful</h1>
            <p>
              Your account has been created. If activation is required, check
              your email before logging in.
            </p>
            <p>
              No email? Check your spam folder. If it failed to send or the link
              expired, register again with the same address for a new one.
            </p>
            <LoginLink next={props.next} />
          </section>
        </Match>
        <Match when={registration()}>
          {(info) => (
            <form class="account-form" novalidate onSubmit={submit}>
              <h1>
                {info().registrationStatus === "FIRST_USER"
                  ? "Create administrator account"
                  : "Register"}
              </h1>
              <label>
                Name
                <input
                  aria-describedby={
                    errors().username ? "register-name-error" : undefined
                  }
                  aria-invalid={errors().username ? "true" : undefined}
                  autocomplete="nickname"
                  value={username()}
                  onInput={(event) => setUsername(event.currentTarget.value)}
                  required
                />
              </label>
              <FieldError
                id="register-name-error"
                message={errors().username}
              />
              <label>
                Email
                <input
                  aria-describedby={
                    errors().email ? "register-email-error" : undefined
                  }
                  aria-invalid={errors().email ? "true" : undefined}
                  autocomplete="email"
                  type="email"
                  value={email()}
                  onInput={(event) => setEmail(event.currentTarget.value)}
                  required
                />
              </label>
              <FieldError id="register-email-error" message={errors().email} />
              <PasswordInput
                autocomplete="new-password"
                error={errors().password}
                label="Password"
                value={password()}
                onInput={setPassword}
              />
              <PasswordInput
                autocomplete="new-password"
                error={errors().confirm}
                label="Confirm password"
                value={confirm()}
                onInput={setConfirm}
              />
              <Show when={info().turnstileSiteKey}>
                <div ref={turnstileContainer} />
              </Show>
              <Show when={message()}>
                {(text) => <p role="alert">{text()}</p>}
              </Show>
              <button class="button-primary">Register</button>
              <LoginLink next={props.next} />
            </form>
          )}
        </Match>
      </Switch>
    </main>
  );
}

function LoginLink(props: { next?: string }) {
  const path = () =>
    props.next === undefined ? "/login" : loginPath(props.next);
  return <AppLink href={path()}>Login</AppLink>;
}

export function Activate(props: { token: string }) {
  const [result, setResult] = createSignal<"idle" | "success" | "error">(
    "idle",
  );
  const [message, setMessage] = createSignal("");

  async function activate(event: Event) {
    event.preventDefault();
    try {
      await api(
        `/activate/${encodeURIComponent(props.token)}`,
        successResponse,
        { method: "POST" },
      );
      setResult("success");
    } catch (cause) {
      setMessage(messageOf(cause, "Could not activate the account."));
      setResult("error");
    }
  }

  return (
    <main>
      <section class="account-result">
        <h1>Account activation</h1>
        <Show
          when={result() === "idle"}
          fallback={
            <Switch>
              <Match when={result() === "success"}>
                <p role="status">Your account has been activated.</p>
              </Match>
              <Match when={result() === "error"}>
                <p role="alert">{message()}</p>
              </Match>
            </Switch>
          }
        >
          <form class="account-form" onSubmit={activate}>
            <p>Activate this FeedFathom account?</p>
            <button class="button-primary">Activate account</button>
          </form>
        </Show>
        <LoginLink />
      </section>
    </main>
  );
}

export function PasswordReset() {
  const [email, setEmail] = createSignal("");
  const [sent, setSent] = createSignal(false);
  const { errors, message, submit } = createAccountForm({
    fallback: "Could not send the email.",
    async send() {
      await api("/password-reset", successResponse, {
        json: { email: email() },
        method: "POST",
        request: passwordResetRequest,
      });
      setSent(true);
    },
    values: () => ({ email: email() }),
  });

  return (
    <main>
      <Show
        when={!sent()}
        fallback={
          <section class="account-result">
            <h1>Reset your password</h1>
            <p role="status">
              If that address has an account here, a reset link is on its way.
              The link is good for {passwordResetLifetime.words}.
            </p>
            <LoginLink />
          </section>
        }
      >
        <form class="account-form" novalidate onSubmit={submit}>
          <h1>Reset your password</h1>
          <label>
            Email
            <input
              aria-describedby={
                errors().email ? "reset-email-error" : undefined
              }
              aria-invalid={errors().email ? "true" : undefined}
              autocomplete="email"
              type="email"
              value={email()}
              onInput={(event) => setEmail(event.currentTarget.value)}
              required
            />
          </label>
          <FieldError id="reset-email-error" message={errors().email} />
          <Show when={message()}>{(text) => <p role="alert">{text()}</p>}</Show>
          <button class="button-primary">Send reset link</button>
          <LoginLink />
        </form>
      </Show>
    </main>
  );
}

export function PasswordResetConfirm(props: { token: string }) {
  const [password, setPassword] = createSignal("");
  const [confirm, setConfirm] = createSignal("");
  const [done, setDone] = createSignal(false);
  const { errors, message, submit } = createAccountForm({
    fallback: "Could not reset the password.",
    async send() {
      await api("/password-reset/confirm", successResponse, {
        json: {
          password1: password(),
          password2: confirm(),
          token: props.token,
        },
        method: "POST",
        request: passwordResetConfirmRequest,
      });
      setDone(true);
    },
    values: () => ({ confirm: confirm(), password: password() }),
  });

  return (
    <main>
      <Show
        when={!done()}
        fallback={
          <section class="account-result">
            <h1>Reset your password</h1>
            <p role="status">
              Your password has been changed, and every other session has been
              signed out.
            </p>
            <LoginLink />
          </section>
        }
      >
        <form class="account-form" novalidate onSubmit={submit}>
          <h1>Choose a new password</h1>
          <PasswordInput
            autocomplete="new-password"
            error={errors().password}
            label="New password"
            value={password()}
            onInput={setPassword}
          />
          <PasswordInput
            autocomplete="new-password"
            error={errors().confirm}
            label="Confirm password"
            value={confirm()}
            onInput={setConfirm}
          />
          <Show when={message()}>{(text) => <p role="alert">{text()}</p>}</Show>
          <button class="button-primary">Set new password</button>
          <LoginLink />
        </form>
      </Show>
    </main>
  );
}

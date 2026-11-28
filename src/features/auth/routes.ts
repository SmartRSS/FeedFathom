import { Elysia } from "elysia";
import { Type } from "typebox";
import Schema from "typebox/schema";
import { isDisposableEmail } from "disposable-email-domains-js";
import type { AppConfig } from "#platform/config.ts";
import type * as runtime from "#platform/runtime.ts";
import type * as auth from "#features/auth/services.ts";
import { mailConfigured, sendLater } from "#features/auth/mail-sender.ts";
import {
  activationLifetimeMs,
  digestToken,
  issueToken,
} from "#features/auth/account-tokens.ts";
import {
  createAuthPlugin,
  sessionCookie,
  sessionHeader,
  userFor,
} from "#features/auth/session-plugin.ts";
import {
  activationParams,
  loginRequest,
  passwordRequest,
  passwordResetConfirmRequest,
  passwordResetRequest,
  registerRequest,
  sessionParams,
} from "#shared/contracts/requests.ts";
import {
  registrationResponse,
  sessionResponse,
  sessionsResponse,
  successResponse,
} from "#shared/contracts/responses.ts";
import { turnstileOrigin } from "#shared/contracts/turnstile.ts";
import { json, jsonError } from "#platform/http/json.ts";

export type AuthRouteServices = Pick<
  typeof auth,
  "authThrottle" | "mailSender" | "usersDataService"
> &
  Pick<typeof runtime, "fetcher" | "password"> & { config: AppConfig };

const turnstileResponseCheck = Schema.Compile(
  Type.Object({ success: Type.Boolean() }, { additionalProperties: true }),
);

async function validateCaptcha(
  token: string | undefined,
  secret: string,
  fetchFn: (typeof runtime)["fetcher"],
) {
  if (!token) return false;
  try {
    const response = await fetchFn(
      new URL("/turnstile/v0/siteverify", turnstileOrigin),
      {
        body: JSON.stringify({ response: token, secret }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    const result: unknown = await response.json();
    return (
      response.ok && turnstileResponseCheck.Check(result) && result.success
    );
  } catch (error) {
    console.error("Turnstile verification failed:", error);
    return false;
  }
}

function clientAddress(
  request: Request,
  server: { requestIP(request: Request): null | { address: string } } | null,
  trustedHeader: string | undefined,
): string {
  const forwarded = trustedHeader
    ? request.headers.get(trustedHeader)?.split(",")[0]?.trim()
    : undefined;
  if (forwarded) return forwarded;
  return server?.requestIP(request)?.address ?? "unknown";
}

const accepted = () => json(successResponse, { success: true });
const registrationDisabled = () =>
  jsonError("Registration is currently disabled", 403);
const tooManyAttempts = () =>
  jsonError("Too many attempts. Try again later.", 429);
const invalidResetLink = () =>
  jsonError("This reset link is no longer valid.", 400);

export const createAuthRoutes = (services: AuthRouteServices) => {
  const { authThrottle, config, fetcher, mailSender, password } = services;
  const { usersDataService } = services;
  const mailEnabled = mailConfigured(config);
  const addressOf = (
    request: Request,
    server: Parameters<typeof clientAddress>[1],
  ) => clientAddress(request, server, config.TRUSTED_PROXY_HEADER);
  const sendActivation = (email: string, token: string) => {
    sendLater(
      "Activation",
      () => mailSender.sendActivationEmail(email, token),
      () => usersDataService.withdrawActivationToken(token),
    );
  };

  const accountRoutes = new Elysia()
    .use(createAuthPlugin(services))
    .post(
      "/api/options/password",
      { body: passwordRequest },
      async ({ body, sid, user }) => {
        const incorrect = jsonError("Current password is incorrect.", 400);
        if (!(await authThrottle.attemptPasswordChange(user.id)))
          return tooManyAttempts();
        const account = await usersDataService.findUser(user.email);
        if (
          !account ||
          !(await password.verify(body.oldPassword, account.password))
        )
          return incorrect;
        const updated = await usersDataService.updatePassword(
          account.id,
          account.password,
          await password.hash(body.password1),
          sid,
        );
        if (!updated) return incorrect;
        await authThrottle.passwordChanged(user.id);
        return accepted();
      },
    )
    .get("/api/options/sessions", async ({ sid, user }) =>
      json(sessionsResponse, {
        sessions: await usersDataService.listSessions(user.id, sid),
      }),
    )
    .delete(
      "/api/options/sessions/:id",
      { params: sessionParams },
      async ({ params, user }) => {
        await usersDataService.deleteSessionById(user.id, params.id);
        return accepted();
      },
    )
    .delete("/api/options/sessions", async ({ sid, user }) => {
      await usersDataService.deleteOtherSessions(user.id, sid);
      return accepted();
    });

  return new Elysia()
    .post(
      "/api/login",
      { body: loginRequest },
      async ({ body: parsed, request, server }) => {
        const address = addressOf(request, server);
        const wrongLoginData = jsonError("Email or password is wrong.", 401);

        if (!(await authThrottle.attempt("login", address, parsed.email))) {
          return wrongLoginData;
        }

        const user = await usersDataService.findUser(parsed.email);
        if (
          !user ||
          !(await password.verify(parsed.password, user.password)) ||
          user.status !== "active"
        ) {
          if (!user) await password.hash(parsed.password);
          return wrongLoginData;
        }

        const sid = await usersDataService.createSession(
          user.id,
          user.password,
          request.headers.get("user-agent"),
        );
        if (!sid) return wrongLoginData;
        await authThrottle.succeeded("login", address, parsed.email);
        return json(successResponse, { success: true }, 200, {
          "set-cookie": sessionHeader(sid, config.production),
        });
      },
    )
    .get("/api/session", async ({ cookie }) => {
      const user = await userFor(cookie[sessionCookie]?.value, services);
      const { mailDomain } = config;
      return json(sessionResponse, {
        ...(mailDomain ? { mailDomain } : {}),
        user,
      });
    })
    .post("/api/logout", async ({ cookie }) => {
      const sid = cookie[sessionCookie]?.value;
      if (typeof sid === "string") await usersDataService.deleteSession(sid);
      return json(successResponse, { success: true }, 200, {
        "set-cookie": sessionHeader("", config.production, 0),
      });
    })
    .get("/api/register", async () => {
      const count = await usersDataService.getUserCount();
      return json(registrationResponse, {
        passwordResetEnabled: mailEnabled,
        registrationStatus:
          count === 0
            ? "FIRST_USER"
            : config.ENABLE_REGISTRATION
              ? "ENABLED"
              : "DISABLED",
        turnstileSiteKey: config.TURNSTILE_SITE_KEY ?? null,
      });
    })
    .post(
      "/api/register",
      { body: registerRequest },
      async ({ body: request, request: httpRequest, server }) => {
        if (
          config.TURNSTILE_SECRET_KEY &&
          !(await validateCaptcha(
            request["cf-turnstile-response"],
            config.TURNSTILE_SECRET_KEY,
            fetcher,
          ))
        ) {
          return jsonError("Invalid CAPTCHA", 400);
        }
        const userCount = await usersDataService.getUserCount();
        if (userCount > 0 && !config.ENABLE_REGISTRATION)
          return registrationDisabled();
        if (
          config.ALLOWED_EMAILS.length > 0 &&
          !config.ALLOWED_EMAILS.includes(request.email)
        ) {
          return jsonError("This email address may not register", 403);
        }
        if (isDisposableEmail(request.email)) return accepted();

        if (userCount > 0) {
          const address = addressOf(httpRequest, server);
          if (!(await authThrottle.attempt("register", address, request.email)))
            return tooManyAttempts();
        }

        const passwordHash = await password.hash(request.password);
        const existing = await usersDataService.findUser(request.email);
        if (existing) {
          if (mailEnabled) {
            if (existing.status === "inactive") {
              const { expiresAt, token } = issueToken(activationLifetimeMs);
              if (
                await usersDataService.refreshActivationToken(
                  existing.id,
                  token,
                  expiresAt,
                )
              )
                sendActivation(existing.email, token);
            } else {
              const resetToken = await usersDataService.startPasswordReset(
                existing.id,
              );
              sendLater("Account-exists", () =>
                mailSender.sendAccountExistsEmail(existing.email, resetToken),
              );
            }
          }
          return accepted();
        }

        const activation = mailEnabled
          ? issueToken(activationLifetimeMs)
          : undefined;
        const outcome = await usersDataService.createUser(
          {
            email: request.email,
            name: request.username,
            passwordHash,
            ...(activation
              ? {
                  activationToken: activation.token,
                  activationTokenExpiresAt: activation.expiresAt,
                  status: "inactive",
                }
              : { status: "active" }),
          },
          config.ENABLE_REGISTRATION,
        );
        if (outcome === "closed") return registrationDisabled();
        if (outcome === "exists") return accepted();
        if (activation) sendActivation(request.email, activation.token);
        return accepted();
      },
    )
    .post(
      "/api/activate/:token",
      { params: activationParams },
      async ({ params: decoded }) => {
        if (!(await usersDataService.activate(decoded.token)))
          return jsonError("Invalid activation token.", 400);
        return accepted();
      },
    )
    .post(
      "/api/password-reset",
      { body: passwordResetRequest },
      async ({ body: { email }, request, server }) => {
        const address = addressOf(request, server);
        if (
          !mailEnabled ||
          !(await authThrottle.attempt("password-reset", address, email))
        ) {
          return accepted();
        }

        const user = await usersDataService.findUser(email);
        if (user?.status !== "active") return accepted();

        const token = await usersDataService.startPasswordReset(user.id);
        sendLater("Password reset", () =>
          mailSender.sendPasswordResetEmail(user.email, token),
        );
        return accepted();
      },
    )
    .post(
      "/api/password-reset/confirm",
      { body: passwordResetConfirmRequest },
      async ({ body: parsed }) => {
        if (!mailEnabled) return invalidResetLink();

        const user = await usersDataService.findUserByPasswordResetToken(
          digestToken(parsed.token),
        );
        if (!user) return invalidResetLink();

        const spent = await usersDataService.completePasswordReset(
          user.id,
          digestToken(parsed.token),
          await password.hash(parsed.password1),
        );
        if (!spent) return invalidResetLink();
        return accepted();
      },
    )
    .use(accountRoutes);
};

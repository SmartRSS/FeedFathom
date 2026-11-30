import { describe, expect, test } from "bun:test";
import { loadConfig, type MailProvider } from "#platform/config.ts";

const databaseUrl =
  "postgresql://feedfathom:secret@db.example.com:5432/feedfathom";

describe("loadConfig", () => {
  test("applies defaults and removes unrelated environment values", () => {
    expect(
      loadConfig({
        DATABASE_URL: databaseUrl,
        PATH: "/usr/bin",
        UNUSED: "value",
      }),
    ).toEqual({
      ALLOWED_EMAILS: [],
      ARTICLE_STALE_AFTER_DAYS: 365,
      CLEANUP_INTERVAL: 3600,
      DATABASE_URL: databaseUrl,
      DB_POOL_MAX: 10,
      ENABLE_REGISTRATION: false,
      GATHER_JOBS_INTERVAL: 20,
      LOCK_DURATION: 60,
      MAIL_ENABLED: false,
      REDIS_CONNECT_TIMEOUT_MS: 10_000,
      REDIS_QUIT_TIMEOUT_MS: 5000,
      REDIS_URL: "redis://redis:6379",
      SLOW_REQUEST_MS: 500,
      USER_DORMANT_AFTER_DAYS: 365,
      USER_EXPIRY_DAYS: 730,
      WORKER_CONCURRENCY: 25,
      production: false,
    });
  });

  test("transforms configured strings", () => {
    expect(
      loadConfig({
        ALLOWED_EMAILS: "one@example.com,, two@example.com ",
        CLEANUP_INTERVAL: "20",
        DATABASE_URL: databaseUrl,
        DB_POOL_MAX: "3",
        ENABLE_REGISTRATION: "true",
        GATHER_JOBS_INTERVAL: "6",
        LOCK_DURATION: "7",
        MAIL_ENABLED: "true",
        MAIL_RELAY_SECRET: "relay-secret",
        WORKER_CONCURRENCY: "8",
      }),
    ).toMatchObject({
      ALLOWED_EMAILS: ["one@example.com", "two@example.com"],
      CLEANUP_INTERVAL: 20,
      DATABASE_URL: databaseUrl,
      DB_POOL_MAX: 3,
      ENABLE_REGISTRATION: true,
      GATHER_JOBS_INTERVAL: 6,
      LOCK_DURATION: 7,
      MAIL_ENABLED: true,
      MAIL_RELAY_SECRET: "relay-secret",
      WORKER_CONCURRENCY: 8,
    });
  });

  test("requires a database URL", () => {
    expect(() => loadConfig({})).toThrow("Invalid config");
  });

  test.each([
    "https://db.example.com/feedfathom",
    "postgresql:///feedfathom",
    "postgresql://db.example.com",
    "not a URL",
  ])("rejects invalid database URL %s", (value) => {
    expect(() => loadConfig({ DATABASE_URL: value })).toThrow("Invalid config");
  });

  test.each(["postgres:", "postgresql:"])(
    "accepts the %s protocol",
    (protocol) => {
      const value = `${protocol}//db.example.com/feedfathom`;
      expect(loadConfig({ DATABASE_URL: value }).DATABASE_URL).toBe(value);
    },
  );

  test.each(["http://cache.example.com", "redis://", "not a URL"])(
    "rejects invalid Redis URL %s",
    (value) => {
      expect(() =>
        loadConfig({ DATABASE_URL: databaseUrl, REDIS_URL: value }),
      ).toThrow("Invalid config");
    },
  );

  test.each(["redis:", "rediss:"])(
    "accepts the %s protocol for Redis",
    (protocol) => {
      const value = `${protocol}//cache.example.com:6379`;
      expect(
        loadConfig({ DATABASE_URL: databaseUrl, REDIS_URL: value }).REDIS_URL,
      ).toBe(value);
    },
  );

  test.each([undefined, "", "   "])(
    "requires a non-blank mail relay secret when mail is enabled",
    (secret) => {
      expect(() =>
        loadConfig({
          DATABASE_URL: databaseUrl,
          MAIL_ENABLED: "true",
          MAIL_RELAY_SECRET: secret,
        }),
      ).toThrow("Invalid config");
    },
  );

  test.each([
    ["both blank (off)", " ", "", undefined, undefined],
    ["both set", " secret ", "site", "secret", "site"],
  ])(
    "accepts Turnstile keys that are %s",
    (_case, secret, site, expectedSecret, expectedSite) => {
      const loaded = loadConfig({
        DATABASE_URL: databaseUrl,
        TURNSTILE_SECRET_KEY: secret,
        TURNSTILE_SITE_KEY: site,
      });
      expect(loaded.TURNSTILE_SECRET_KEY).toBe(expectedSecret);
      expect(loaded.TURNSTILE_SITE_KEY).toBe(expectedSite);
    },
  );

  test.each([
    { TURNSTILE_SITE_KEY: "site" },
    { TURNSTILE_SECRET_KEY: "secret" },
    { TURNSTILE_SECRET_KEY: "secret", TURNSTILE_SITE_KEY: "" },
    { TURNSTILE_SECRET_KEY: "   ", TURNSTILE_SITE_KEY: "site" },
  ])("rejects incomplete Turnstile configuration %#", (environment) => {
    expect(() =>
      loadConfig({ DATABASE_URL: databaseUrl, ...environment }),
    ).toThrow(
      "TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY must both be configured",
    );
  });

  test.each([
    { MAILJET_API_KEY: "key" },
    { MAILJET_API_KEY: "key", MAILJET_API_SECRET: " " },
    { MAILJET_API_SECRET: "secret" },
  ])("rejects incomplete Mailjet configuration %#", (environment) => {
    expect(() =>
      loadConfig({
        DATABASE_URL: databaseUrl,
        FEED_FATHOM_DOMAIN: "feeds.example.com",
        ...environment,
      }),
    ).toThrow("MAILJET_API_KEY and MAILJET_API_SECRET must both be configured");
  });

  test.each([
    { CLOUDFLARE_EMAIL_ACCOUNT_ID: "account" },
    { CLOUDFLARE_EMAIL_API_TOKEN: "token" },
  ])("rejects incomplete Cloudflare mail configuration %#", (environment) => {
    expect(() =>
      loadConfig({
        DATABASE_URL: databaseUrl,
        FEED_FATHOM_DOMAIN: "feeds.example.com",
        ...environment,
      }),
    ).toThrow(
      "CLOUDFLARE_EMAIL_ACCOUNT_ID and CLOUDFLARE_EMAIL_API_TOKEN must both be configured",
    );
  });

  test.each<[Record<string, string>, MailProvider]>([
    [
      { MAILJET_API_KEY: "key", MAILJET_API_SECRET: "secret" },
      { apiKey: "key", apiSecret: "secret", name: "Mailjet" },
    ],
    [
      {
        CLOUDFLARE_EMAIL_ACCOUNT_ID: "account",
        CLOUDFLARE_EMAIL_API_TOKEN: "token",
      },
      { accountId: "account", apiToken: "token", name: "Cloudflare" },
    ],
    [
      { POSTMARK_SERVER_TOKEN: "token" },
      { name: "Postmark", serverToken: "token" },
    ],
    [{ RESEND_API_KEY: "key" }, { apiKey: "key", name: "Resend" }],
  ])(
    "selects the provider whose credentials are set %#",
    (environment, provider) => {
      expect(
        loadConfig({
          DATABASE_URL: databaseUrl,
          FEED_FATHOM_DOMAIN: "feeds.example.com",
          ...environment,
        }).mailProvider,
      ).toEqual(provider);
    },
  );

  test("leaves outgoing mail off with no provider credentials", () => {
    expect(loadConfig({ DATABASE_URL: databaseUrl }).mailProvider).toBe(
      undefined,
    );
  });

  test("refuses credentials for more than one mail provider", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: databaseUrl,
        FEED_FATHOM_DOMAIN: "feeds.example.com",
        MAILJET_API_KEY: "key",
        MAILJET_API_SECRET: "secret",
        RESEND_API_KEY: "key",
      }),
    ).toThrow("Configure one outgoing mail provider, not Mailjet and Resend");
  });

  test("treats a blank value as unset", () => {
    const defaults = loadConfig({ DATABASE_URL: databaseUrl });
    expect(
      loadConfig({
        DATABASE_URL: databaseUrl,
        DB_POOL_MAX: "",
        REDIS_URL: "",
        WORKER_CONCURRENCY: "",
      }),
    ).toEqual(defaults);
  });

  test("production follows NODE_ENV", () => {
    expect(
      loadConfig({ DATABASE_URL: databaseUrl, NODE_ENV: "production" })
        .production,
    ).toBe(true);
    expect(
      loadConfig({ DATABASE_URL: databaseUrl, NODE_ENV: "development" })
        .production,
    ).toBe(false);
  });

  test.each([
    ["localhost:3456", "http://localhost:3456"],
    ["127.0.0.1:3456", "http://127.0.0.1:3456"],
    ["localhost.example.com", "https://localhost.example.com"],
    ["feeds.example.com", "https://feeds.example.com"],
    ["feeds.example.com:8443", "https://feeds.example.com:8443"],
  ])("serves %s at %s", (domain, origin) => {
    expect(
      loadConfig({ DATABASE_URL: databaseUrl, FEED_FATHOM_DOMAIN: domain })
        .publicOrigin?.origin,
    ).toBe(origin);
  });

  test("refuses mail provider credentials with no public origin to link to", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: databaseUrl,
        POSTMARK_SERVER_TOKEN: "token",
      }),
    ).toThrow("FEED_FATHOM_DOMAIN is required");
  });

  test.each([
    ["false", "feeds.example.com", undefined, undefined],
    ["true", "", undefined, undefined],
    ["true", "feeds.example.com:8443", undefined, "feeds.example.com"],
    ["true", "app.example.com", "mail.example.com", "mail.example.com"],
    ["true", "app.example.com", "", "app.example.com"],
    ["true", "", "", undefined],
  ])(
    "mints newsletter addresses only with mail enabled (%p, %p, %p)",
    (mailEnabled, domain, mailDomain, expected) => {
      expect(
        loadConfig({
          DATABASE_URL: databaseUrl,
          FEED_FATHOM_DOMAIN: domain,
          MAIL_DOMAIN: mailDomain,
          MAIL_ENABLED: mailEnabled,
          MAIL_RELAY_SECRET: "relay-secret",
        }).mailDomain,
      ).toBe(expected);
    },
  );

  test("rejects invalid numeric values", () => {
    expect(() =>
      loadConfig({ DATABASE_URL: databaseUrl, WORKER_CONCURRENCY: "many" }),
    ).toThrow("Invalid config");
  });
});

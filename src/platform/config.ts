import { type } from "arktype";
import { isLoopbackHostname } from "#shared/net/private-network-guard.ts";

const defaults: Readonly<Record<string, string>> = {
  ALLOWED_EMAILS: "",
  ARTICLE_STALE_AFTER_DAYS: "365",
  CLEANUP_INTERVAL: "3600",
  DB_POOL_MAX: "10",
  ENABLE_REGISTRATION: "false",
  GATHER_JOBS_INTERVAL: "20",
  LOCK_DURATION: "60",
  MAIL_ENABLED: "false",
  REDIS_CONNECT_TIMEOUT_MS: "10000",
  REDIS_QUIT_TIMEOUT_MS: "5000",
  REDIS_URL: "redis://redis:6379",
  SLOW_REQUEST_MS: "500",
  USER_DORMANT_AFTER_DAYS: "365",
  USER_EXPIRY_DAYS: "730",
  WORKER_CONCURRENCY: "25",
};

const integer = type(/^\d+$/).pipe(Number);

const booleanString = type("string").pipe((value) => value === "true");

const optionalString = type("string").pipe(
  (value): string | undefined => value.trim() || undefined,
);

const databaseUrl = type("string").pipe((value) => {
  const parsed = new URL(value);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname === "/" ||
    !parsed.pathname
  ) {
    throw new Error(
      "DATABASE_URL must be a postgres: or postgresql: URL with a host and database",
    );
  }
  return value;
});

const redisUrl = type("string").pipe((value) => {
  const parsed = new URL(value);
  if (!["redis:", "rediss:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("REDIS_URL must be a redis: or rediss: URL with a host");
  }
  return value;
});

const configSchema = type({
  "+": "delete",
  ALLOWED_EMAILS: type("string").pipe((value) =>
    value
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  ),
  ENABLE_REGISTRATION: booleanString,
  WORKER_CONCURRENCY: integer.to("1 <= number.integer <= 128"),
  DB_POOL_MAX: integer.to("1 <= number.integer <= 100"),
  LOCK_DURATION: integer.to("1 <= number.integer <= 86400"),
  CLEANUP_INTERVAL: integer.to("20 <= number.integer <= 2592000"),
  USER_DORMANT_AFTER_DAYS: integer.to("0 <= number.integer <= 36500"),
  ARTICLE_STALE_AFTER_DAYS: integer.to("0 <= number.integer <= 36500"),
  USER_EXPIRY_DAYS: integer.to("0 <= number.integer <= 36500"),
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  REDIS_CONNECT_TIMEOUT_MS: integer.to("100 <= number.integer <= 600000"),
  REDIS_QUIT_TIMEOUT_MS: integer.to("100 <= number.integer <= 600000"),
  GATHER_JOBS_INTERVAL: integer.to("5 <= number.integer <= 86400"),
  "PORT?": integer.to("1 <= number.integer <= 65535"),
  SLOW_REQUEST_MS: integer.to("1 <= number.integer <= 600000"),
  MAIL_ENABLED: booleanString,
  "MAIL_DOMAIN?": optionalString,
  "MAIL_RELAY_SECRET?": optionalString,
  "MAILJET_API_KEY?": optionalString,
  "MAILJET_API_SECRET?": optionalString,
  "CLOUDFLARE_EMAIL_ACCOUNT_ID?": optionalString,
  "CLOUDFLARE_EMAIL_API_TOKEN?": optionalString,
  "POSTMARK_SERVER_TOKEN?": optionalString,
  "RESEND_API_KEY?": optionalString,
  "FEED_FATHOM_DOMAIN?": optionalString,
  "FEEDFATHOM_BUILD?": optionalString,
  "TRUSTED_PROXY_HEADER?": optionalString,
  "TURNSTILE_SITE_KEY?": optionalString,
  "TURNSTILE_SECRET_KEY?": optionalString,
});

function withDefaults(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment))
    if (value !== undefined) values[name] = value;
  for (const [name, value] of Object.entries(defaults)) values[name] ||= value;
  return values;
}

type ParsedConfig = typeof configSchema.infer;

export type MailProvider =
  | { name: "Mailjet"; apiKey: string; apiSecret: string }
  | { name: "Cloudflare"; accountId: string; apiToken: string }
  | { name: "Postmark"; serverToken: string }
  | { name: "Resend"; apiKey: string };

export type AppConfig = ParsedConfig & {
  production: boolean;
  publicOrigin?: URL;
  mailDomain?: string | undefined;
  mailProvider?: MailProvider;
};

function newsletterMailDomain(config: {
  FEED_FATHOM_DOMAIN?: string | undefined;
  MAIL_DOMAIN?: string | undefined;
  MAIL_ENABLED: boolean;
}): string | undefined {
  if (!config.MAIL_ENABLED) return undefined;
  return (config.MAIL_DOMAIN ?? config.FEED_FATHOM_DOMAIN)?.replace(
    /:\d+$/u,
    "",
  );
}

function requirePair(
  names: string,
  first: string | undefined,
  second: string | undefined,
) {
  if ((first === undefined) !== (second === undefined))
    throw new Error(`${names} must both be configured`);
}

function configuredMailProvider(
  parsed: ParsedConfig,
): MailProvider | undefined {
  requirePair(
    "MAILJET_API_KEY and MAILJET_API_SECRET",
    parsed.MAILJET_API_KEY,
    parsed.MAILJET_API_SECRET,
  );
  requirePair(
    "CLOUDFLARE_EMAIL_ACCOUNT_ID and CLOUDFLARE_EMAIL_API_TOKEN",
    parsed.CLOUDFLARE_EMAIL_ACCOUNT_ID,
    parsed.CLOUDFLARE_EMAIL_API_TOKEN,
  );
  const providers: MailProvider[] = [];
  if (parsed.MAILJET_API_KEY && parsed.MAILJET_API_SECRET)
    providers.push({
      apiKey: parsed.MAILJET_API_KEY,
      apiSecret: parsed.MAILJET_API_SECRET,
      name: "Mailjet",
    });
  if (parsed.CLOUDFLARE_EMAIL_ACCOUNT_ID && parsed.CLOUDFLARE_EMAIL_API_TOKEN)
    providers.push({
      accountId: parsed.CLOUDFLARE_EMAIL_ACCOUNT_ID,
      apiToken: parsed.CLOUDFLARE_EMAIL_API_TOKEN,
      name: "Cloudflare",
    });
  if (parsed.POSTMARK_SERVER_TOKEN)
    providers.push({
      name: "Postmark",
      serverToken: parsed.POSTMARK_SERVER_TOKEN,
    });
  if (parsed.RESEND_API_KEY)
    providers.push({ apiKey: parsed.RESEND_API_KEY, name: "Resend" });
  if (providers.length > 1)
    throw new Error(
      `Configure one outgoing mail provider, not ${providers.map((provider) => provider.name).join(" and ")}`,
    );
  return providers[0];
}

function publicOrigin(host: string | undefined): URL | undefined {
  if (host === undefined) return undefined;
  const hostname = host.replace(/:\d+$/u, "");
  const protocol = isLoopbackHostname(hostname) ? "http" : "https";
  return new URL(`${protocol}://${host}`);
}

export function loadConfig(
  environment: Readonly<Record<string, string | undefined>>,
): AppConfig {
  try {
    const parsed = configSchema.assert(withDefaults(environment));
    if (parsed.MAIL_ENABLED && parsed.MAIL_RELAY_SECRET === undefined) {
      throw new Error(
        "MAIL_RELAY_SECRET is required when MAIL_ENABLED is true",
      );
    }
    requirePair(
      "TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY",
      parsed.TURNSTILE_SITE_KEY,
      parsed.TURNSTILE_SECRET_KEY,
    );
    const mailProvider = configuredMailProvider(parsed);
    const origin = publicOrigin(parsed.FEED_FATHOM_DOMAIN);
    if (mailProvider && !origin)
      throw new Error(
        "FEED_FATHOM_DOMAIN is required when outgoing mail is configured, for the links mail carries",
      );
    const mailDomain = newsletterMailDomain(parsed);
    return {
      ...parsed,
      ...(mailDomain ? { mailDomain } : {}),
      ...(mailProvider ? { mailProvider } : {}),
      production: environment["NODE_ENV"] === "production",
      ...(origin ? { publicOrigin: origin } : {}),
    };
  } catch (cause) {
    const details = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Invalid config: ${details}`, { cause });
  }
}

export const config = loadConfig(process.env);

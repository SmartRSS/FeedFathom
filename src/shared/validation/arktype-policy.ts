import { type } from "arktype";
import {
  isEmailAddress,
  isWebUrl,
  maxEmailAddressLength,
} from "./address-shape.ts";

type SubscriptionTarget =
  | { kind: "email"; value: string }
  | { kind: "feed"; value: string };

const nonblankString = type("string").matching(/\S/);

export const webUrl = type("string").narrow(
  (value, ctx) => isWebUrl(value) || ctx.mustBe("a web URL"),
);

const nonPrintablePattern = /[\u0000-\u0008\v\f\u000E-\u001F\u007F-\u009F]/u;
export const plainText = type("string").narrow(
  (value, ctx) => !nonPrintablePattern.test(value) || ctx.mustBe("plain text"),
);

export const jsonDate = type("string").narrow((value, ctx) => {
  const date = new Date(value);
  return (
    (!Number.isNaN(date.getTime()) && date.toJSON() === value) ||
    ctx.mustBe("a JSON date")
  );
});

export const normalizedNonblankString = nonblankString.pipe((value) =>
  value.trim(),
);

export const normalizedWebUrl = nonblankString
  .narrow((value, ctx) => isWebUrl(value) || ctx.mustBe("a web URL"))
  .pipe((value) => value.trim());

export const normalizedEmailAddress = nonblankString
  .narrow(
    (value, ctx) =>
      (isEmailAddress(value) && value.trim().length <= maxEmailAddressLength) ||
      ctx.mustBe("an email address"),
  )
  .pipe((value) => value.trim().toLowerCase());

export const normalizedSubscriptionTarget = nonblankString
  .narrow(
    (value, ctx) =>
      isEmailAddress(value) ||
      isWebUrl(value) ||
      ctx.mustBe("an email address or a web URL"),
  )
  .pipe((value): SubscriptionTarget => {
    const normalized = value.trim();
    return isEmailAddress(normalized)
      ? { kind: "email", value: normalized.toLowerCase() }
      : { kind: "feed", value: normalized };
  });

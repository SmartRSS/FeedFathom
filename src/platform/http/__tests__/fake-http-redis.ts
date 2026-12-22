export function createFakeHttpRedis() {
  const expiry = new Map<string, number>();
  const values = new Map<string, string>();
  const buffers = new Map<string, Uint8Array<ArrayBuffer>>();
  const deleted: string[] = [];
  const purgeExpired = (key: string) => {
    const expiresAt = expiry.get(key);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      expiry.delete(key);
      values.delete(key);
      buffers.delete(key);
    }
  };
  const live = (key: string) => {
    purgeExpired(key);
    return values.get(key);
  };
  const liveBuffer = (key: string) => {
    purgeExpired(key);
    return buffers.get(key);
  };
  const pttl = (key: string) => {
    if (live(key) === undefined && liveBuffer(key) === undefined) return -2;
    const expiresAt = expiry.get(key);
    return expiresAt === undefined ? -1 : expiresAt - Date.now();
  };
  const add = (key: string, by: number) => {
    const next = Number(live(key) ?? "0") + by;
    values.set(key, String(next));
    return next;
  };
  const evaluate = (args: string[]) => {
    const [script = "", , key = "", arg = "", ttl = ""] = args;
    if (script.includes("TIME")) {
      const now = Date.now();
      const last = live(key);
      if (last !== undefined && now - Number(last) < Number(arg)) {
        return Number(last) + Number(arg) - now;
      }
      values.set(key, String(now));
      expiry.set(key, now + Number(ttl));
      return 0;
    }
    if (script.includes("longest")) {
      const longest = Math.max(Number(live(key) ?? "0"), Number(arg));
      values.set(key, String(longest));
      expiry.set(key, longest);
      return longest;
    }
    if (script.includes("PXAT")) {
      const keyCount = Number(args[1]);
      const keys = args.slice(2, 2 + keyCount);
      const [retryAt = "", gap = ""] = args.slice(2 + keyCount);
      const slot = Math.max(
        Number(retryAt),
        ...keys.map((slotKey) => Number(live(slotKey) ?? "0") + Number(gap)),
      );
      for (const slotKey of keys) {
        values.set(slotKey, String(slot));
        expiry.set(slotKey, slot + Number(gap));
      }
      return slot;
    }
    if (script.includes("PEXPIRE")) {
      add(key, 1);
      if (pttl(key) < Number(arg)) expiry.set(key, Date.now() + Number(arg));
      return null;
    }
    if (script.includes("DECR")) {
      const waiters = live(key);
      if (waiters === undefined) return 0;
      if (Number(waiters) <= 1) {
        values.delete(key);
        expiry.delete(key);
        return 1;
      }
      return add(key, -1);
    }
    if (live(key) !== arg) return 0;
    values.delete(key);
    expiry.delete(key);
    return 1;
  };
  return {
    buffers,
    async del(key: string) {
      deleted.push(key);
      expiry.delete(key);
      values.delete(key);
      buffers.delete(key);
      return 1;
    },
    deleted,
    async get(key: string) {
      return live(key) ?? null;
    },
    async getBuffer(key: string) {
      const buffer = liveBuffer(key);
      if (buffer !== undefined) return new Uint8Array(buffer);
      const text = live(key);
      return text === undefined ? null : new TextEncoder().encode(text);
    },
    pttl,
    seed(key: string, value: string, ttlMs: number) {
      values.set(key, value);
      buffers.delete(key);
      expiry.set(key, Date.now() + ttlMs);
    },
    async send(command: string, args: string[]) {
      const [key = "", ttlMs = ""] = args;
      if (command === "STRLEN")
        return liveBuffer(key)?.byteLength ?? live(key)?.length ?? 0;
      if (command === "PEXPIRE") {
        if (pttl(key) === -2) return 0;
        expiry.set(key, Date.now() + Number(ttlMs));
        return 1;
      }
      if (command !== "EVAL") throw new Error(`Unexpected ${command}`);
      return evaluate(args);
    },
    async set(
      key: string,
      value: string | Uint8Array,
      ...options: Array<number | string>
    ) {
      if (
        options.includes("NX") &&
        (live(key) !== undefined || liveBuffer(key) !== undefined)
      )
        return null;
      const px = options.indexOf("PX");
      if (px === -1) expiry.delete(key);
      else expiry.set(key, Date.now() + Number(options[px + 1]));
      if (typeof value === "string") {
        values.set(key, value);
        buffers.delete(key);
      } else {
        buffers.set(key, new Uint8Array(value));
        values.delete(key);
      }
      return "OK";
    },
    values,
  };
}

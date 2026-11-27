import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { secretsEqual } from "./auth.mjs";

export const COOKIE = "egress_console";
export const MIN_LENGTH = 12;
const KEY_BYTES = 64;

const derive = (password, salt) =>
  new Promise((resolve, reject) => scrypt(password, salt, KEY_BYTES, (error, key) => (error ? reject(error) : resolve(key))));

/**
 * The console's one secret: `console-password` in the state directory, holding `scrypt$<salt hex>$<hash hex>`. It is
 * read on every call and never cached, so deleting it signs everyone out and a new `create` starts over. The cookie
 * value is an HMAC keyed by the file's contents. It does not queue: the console's op queue (`oneAtATime` in
 * `console.mjs`) is the one place that runs one `scrypt` at a time, because every caller is an op.
 */
export function createPasswords(dir) {
  const file = join(dir, "console-password");
  const stored = () => readFile(file, "utf8").catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
  const cookieFor = (contents) => createHmac("sha256", contents).update("console").digest("hex");

  return {
    /** The file's contents, or null when no password is set. */
    stored,

    /** Sets the password when none is set; returns the file's contents, or null when someone set it first. */
    create: async (password) => {
        const salt = randomBytes(16);
        const contents = `scrypt$${salt.toString("hex")}$${(await derive(password, salt)).toString("hex")}`;
        try {
          await writeFile(file, contents, { flag: "wx", mode: 0o600 });
        } catch (error) {
          if (error?.code === "EEXIST") return null;
          throw error;
        }
        return contents;
    },

    /** Whether `password` is the one `contents` holds. */
    matches: async (contents, password) => {
        const [scheme, salt, hash] = contents.trim().split("$");
        if (scheme !== "scrypt" || !salt || !hash) return false;
        const expected = Buffer.from(hash, "hex");
        const key = await derive(password, Buffer.from(salt, "hex"));
        return key.length === expected.length && timingSafeEqual(key, expected);
    },

    cookieFor,

    /** Whether a request's `Cookie` header carries the cookie for `contents`. */
    signedIn(header, contents) {
      const presented = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(header ?? "")?.[1];
      return presented !== undefined && contents !== null && secretsEqual(presented, cookieFor(contents));
    },
  };
}

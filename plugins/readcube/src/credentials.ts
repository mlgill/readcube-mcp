import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export type Credentials = { email: string; password: string };
export type CredentialProvider = (
  itemId: string,
  vaultId: string,
  keychainServiceName?: string,
) => Promise<Credentials>;

type Runner = (
  command: string,
  args: string[],
  options: { maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;
const forwarded = [
  "HOME",
  "LOGNAME",
  "PATH",
  "SHELL",
  "USER",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "TZ",
  "__CF_USER_TEXT_ENCODING",
];

export function decodeServiceToken(value: string): string {
  const token = value.trim();
  if (token.startsWith("ops_")) return token;
  if (token.length % 2 === 0 && /^[0-9a-f]+$/i.test(token)) {
    const decoded = Buffer.from(token, "hex").toString("utf8");
    if (decoded.startsWith("ops_")) return decoded;
  }
  throw new Error("credential_access_failed");
}

// Prefer the user's named Keychain service-token entry. Only op's
// child environment receives its service token; never mutate process.env.
// A missing Keychain entry permits desktop approval. Denied access, malformed
// tokens and vault/item failures fail closed, without escalating vault access.
export function makeCredentialProvider(
  runner: Runner,
  environment: NodeJS.ProcessEnv,
  platform: string,
): CredentialProvider {
  return async (itemId, vaultId, keychainServiceName) => {
    if (![itemId, vaultId].every((value) => /^[a-z0-9]{26}$/.test(value)))
      throw new Error("credential_reference_invalid");
    if (platform === "darwin" && !keychainServiceName)
      throw Object.assign(new Error("credential_setting_missing"), { setting: "keychainServiceName" });
    try {
      const env: NodeJS.ProcessEnv = {};
      for (const key of forwarded) if (Object.hasOwn(environment, key)) env[key] = environment[key];
      if (platform === "darwin") {
        if (!environment.USER) throw new Error();
        try {
          const result = await runner(
            "/usr/bin/security",
            ["find-generic-password", "-a", environment.USER, "-s", keychainServiceName!, "-w"],
            { maxBuffer: 1024 * 1024, env },
          );
          env.OP_SERVICE_ACCOUNT_TOKEN = decodeServiceToken(result.stdout);
        } catch (error) {
          // security's documented errSecItemNotFound exit status, not unlock denial.
          if (!(error instanceof Error) || (error as Error & { code?: unknown }).code !== 44) throw error;
        }
      }
      const { stdout } = await runner("op", ["item", "get", itemId, "--vault", vaultId, "--format", "json"], {
        maxBuffer: 1024 * 1024,
        env,
      });
      const item = JSON.parse(stdout);
      if (!Array.isArray(item.fields)) throw new Error();
      const usernames = item.fields.filter((field: { purpose?: string }) => field.purpose === "USERNAME");
      const passwords = item.fields.filter((field: { purpose?: string }) => field.purpose === "PASSWORD");
      if (usernames.length !== 1 || passwords.length !== 1) throw new Error();
      const email = usernames[0].value;
      const password = passwords[0].value;
      if (typeof email !== "string" || !email || typeof password !== "string" || !password) throw new Error();
      return { email, password };
    } catch {
      // op errors can contain private item data; do not forward them.
      throw new Error("credential_access_failed");
    }
  };
}

export const credentialsFromOnePassword = makeCredentialProvider(run, process.env, process.platform);

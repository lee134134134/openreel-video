import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Key stored by the OpenCode CLI (`opencode auth login`). The personal
 * account usually lives here while the OpenCode Go key comes from the
 * environment, so both slots are probed at startup.
 */
export function storedOpencodeKey(): string | undefined {
  try {
    const authPath = path.join(os.homedir(), ".local", "share", "opencode", "auth.json");
    const auth = JSON.parse(fs.readFileSync(authPath, "utf8")) as {
      opencode?: { key?: string };
    };
    return auth.opencode?.key || undefined;
  } catch {
    return undefined;
  }
}

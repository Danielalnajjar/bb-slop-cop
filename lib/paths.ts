// Home-relative paths for settings such as `botGhPath`. The backend runs the
// command with `execFile`, which does not expand a tilde.
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Expands a leading `~/` only. A bare `~`, a `~user` form, or any path that
 * merely contains a tilde is returned untouched — guessing at another user's
 * home would resolve a bot wrapper to somewhere its owner never put it.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (!path.startsWith("~/")) return path;
  return join(home, path.slice(2));
}

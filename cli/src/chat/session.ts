import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CommandInputError } from "../command/result";
import { expandHome } from "../app/config/config";
import { matchListedChoice, printNumberedChoices, promptListedChoice } from "../terminal/selection";

export interface ChatFlags {
  config?: string;
  namespace?: string;
  continue?: boolean;
  resume?: boolean;
  session?: string;
  sessionDir?: string;
  noSession?: boolean;
  doctorArgs?: readonly string[];
}

// +spec=Session selection never changes the working profile or the active Plugin.
// +link=component://cli/docs/commands/chat.md
export async function openChatSession(flags: ChatFlags, home: string, profile: string, plugin: string) {
  const selectors = [flags.continue, flags.resume, flags.session].filter(Boolean);
  if (selectors.length > 1) throw new CommandInputError("--continue、--resume、--session 只能指定一个");
  if (flags.noSession && selectors.length) throw new CommandInputError("--no-session 不能与会话恢复参数一起使用");
  const cwd = process.cwd();
  if (flags.noSession) return SessionManager.inMemory(cwd);

  const root = flags.sessionDir ? resolve(expandHome(flags.sessionDir)) : join(home, "sessions");
  const scope = createHash("sha256").update(JSON.stringify([profile, plugin, cwd])).digest("hex");
  const dir = join(root, scope);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!selectors.length) return SessionManager.create(cwd, dir);
  let path: string | undefined;
  if (flags.session) {
    path = SessionManager.findById(cwd, flags.session, dir) ?? resolve(expandHome(flags.session));
  } else {
    const sessions = await SessionManager.list(cwd, dir);
    if (!sessions.length) throw new Error("当前 profile、Plugin 和工作目录没有历史会话");
    if (flags.continue) path = sessions[0].path;
    else {
      printNumberedChoices(sessions, "本地会话", item =>
        `${item.modified.toLocaleString()}  ${item.id}  ${(item.name ?? item.firstMessage).slice(0, 72)}`);
      path = await promptListedChoice({
        question: "请选择会话（编号或 ID，q 取消）：",
        match: answer => matchListedChoice(sessions, answer, item => item.id, item => item.path),
        invalidMessage: "未知会话",
      });
      if (!path) return;
    }
  }
  const session = resumeChatSession(dir, path);
  if (!session) throw new Error("会话不存在或与当前 profile、Plugin、工作目录不匹配");
  return session;
}

// A copied JSONL file must retain its original scope even in another profile's directory.
const scopeEntry = "doctor.scope";

export function markChatSession(session: SessionManager) {
  if (session.isPersisted() && !session.getEntries().some(e => e.type === "custom" && e.customType === scopeEntry)) {
    session.appendCustomEntry(scopeEntry, basename(session.getSessionDir()));
  }
}

export function resumeChatSession(dir: string, path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!path.endsWith(".jsonl") || !stat?.isFile() || !stat.size
    || dirname(realpathSync(path)) !== realpathSync(dir)) return;
  const session = SessionManager.open(path, dir);
  if (session.getCwd() === process.cwd() && session.getEntries().some(e =>
    e.type === "custom" && e.customType === scopeEntry && e.data === basename(dir))) return session;
}

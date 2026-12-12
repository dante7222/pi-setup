import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Preload before Pi or any extension imports. Each test process gets its own
// profile, even when the caller supplied a real PI_CODING_AGENT_DIR.
export const agentDir = mkdtempSync(join(tmpdir(), "pi-setup-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_SCHEDULE_LAUNCHD = "0";
delete process.env.PI_SCHEDULE_DIR;
process.once("exit", () => rmSync(agentDir, { recursive: true, force: true, maxRetries: 3 }));

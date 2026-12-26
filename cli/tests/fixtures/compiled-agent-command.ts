import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { prepareDoctorCommand } from "../../src/app/agent-commands";

if (process.argv.includes("version")) {
  process.stdout.write(JSON.stringify(process.argv.slice(2)));
} else {
  const prepared = prepareDoctorCommand(["--config", "/tmp/doctor-config.yaml"]);
  try {
    const command = join(prepared.shellEnv.PATH!.split(":")[0]!, "doctor");
    const result = spawnSync(command, ["version"]);
    if (result.status !== 0) {
      process.stderr.write(result.stderr);
      process.exitCode = result.status ?? 1;
    } else {
      process.stdout.write(result.stdout);
    }
  } finally {
    prepared.dispose();
  }
}

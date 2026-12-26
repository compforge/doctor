import { test } from "bun:test";
import { checkChat } from "./chat";

const executable = process.env.DOCTOR_TEST_EXECUTABLE;
test.skipIf(!executable)("bundled Doctor runs a Pi turn outside the source tree", async () => {
  await checkChat([executable!]);
}, 25_000);

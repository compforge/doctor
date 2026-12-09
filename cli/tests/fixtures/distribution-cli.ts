import { createServiceCatalog } from "@compforge/doctor-plugin";
import { startDoctor, type Distribution } from "doctor-cli/embed";
import { testPlugin } from "./test-plugin";

const distribution = {
  name: "samplectl",
  version: "2.3.4",
  description: "Sample service diagnostics powered by Doctor",
  commands: "inspect,data,plugin",
  plugins: [
    { id: "sample", version: "1.0.0", services: createServiceCatalog([]) },
    { ...testPlugin, id: "alpha" },
  ],
} satisfies Distribution;

startDoctor(distribution);

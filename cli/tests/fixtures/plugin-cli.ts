import { startDoctor } from "doctor-cli/embed";
import { testPlugin } from "./test-plugin";

startDoctor({ plugins: [testPlugin] });

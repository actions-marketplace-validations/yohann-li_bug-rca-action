import { loadCore } from "./main.mjs";

try {
  const { runProjectCi } = await loadCore();
  await runProjectCi();
} catch (error) {
  console.error("Project CI failed: " + error.message);
  process.exitCode = 1;
}

import { writeFile } from 'node:fs/promises';

import { renderStagingMarkdown, runStagingSoak, stagingConfigFromEnv } from './staging.js';

/**
 * Staging CLI entry point: reads the explicit staging configuration,
 * runs the real row S soak on the staging VM, and writes the measured
 * numbers into the review markdown.
 */
async function main(): Promise<void> {
  const config = stagingConfigFromEnv(process.env);
  const result = await runStagingSoak(config);
  await writeFile(config.reportPath, renderStagingMarkdown(result), 'utf8');
}

await main();

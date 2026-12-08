import path from "node:path";
import {
  type PreparedReport,
  prepareReport,
  withPackagesMetadata,
} from "@react-native-bundle-discovery/shared";
import chalk from "chalk";

export function readBuildReport(
  filePath: string,
  format?: string,
): PreparedReport {
  try {
    // Resolve from current working directory to support relative CLI paths.
    const resolvedPath = path.resolve(filePath);
    // Runtime `require` of the user's JSON file (must not be bundled).
    const report: unknown = require(resolvedPath);
    // Machine-readable output must not be polluted by log lines.
    const noLogs = format === "json" || format === "markdown";
    return prepareReport(report, resolvedPath, noLogs);
  } catch (error) {
    console.error(chalk.red(`Error reading report file: ${filePath}`));
    console.error(error);
    process.exit(1);
  }
}

/**
 * Adds npm data (publish date, deprecation, latest version) to the packages of the report:
 * it's fetched when the report is read, so deprecated/outdated packages are up to date.
 */
export async function addNpmMetadata(
  report: PreparedReport,
  filePath: string,
  { offline = false }: { offline?: boolean } = {},
): Promise<void> {
  const { failed, firstError, stoppedEarly } = await withPackagesMetadata(
    report,
    { offline },
  );
  if (failed > 0) {
    const hint = stoppedEarly
      ? ". The npm registry looks unreachable, pass --offline to skip it"
      : "";
    // stderr: doesn't break the `json`/`markdown` output
    console.error(
      chalk.yellow(
        `Could not fetch npm data for ${failed} package(s) of ${filePath} (${firstError?.message}), cached data is used where available${hint}`,
      ),
    );
  }
}

// Standalone entry that is `require()`d at runtime by the temporary discovery.js
// config generated in `build.ts` / `server.ts` (see `dist/rsdoctor.js`)
import {
  type BundleReport,
  prepareReport,
  transformEsbuildMetafile,
  transformRSDoctorData,
  withComparison,
  withPackagesMetadata,
  withRecommendations,
} from "@react-native-bundle-discovery/shared";

export {
  transformEsbuildMetafile,
  transformRSDoctorData,
  withComparison,
  withRecommendations,
};

export interface LoadReportOptions {
  path: string;
  /** Apply `transformRSDoctorData()` */
  rsdoctor?: boolean;
  /** Apply `transformEsbuildMetafile()` */
  esbuild?: boolean;
  /** "Before" report path, applies `withComparison()` */
  compare?: string | null;
  /** Don't request the npm registry, use only cached npm data */
  offline?: boolean;
}

/** Adds npm data (publish date, deprecation, latest version) to the packages of the report */
async function addNpmMetadata(
  report: BundleReport,
  path: string,
  offline?: boolean,
): Promise<void> {
  const { failed, firstError, stoppedEarly } = await withPackagesMetadata(
    report,
    { offline },
  );
  if (failed > 0) {
    const hint = stoppedEarly
      ? ". The npm registry looks unreachable, pass --offline to skip it"
      : "";
    console.warn(
      `[react-native-bundle-discovery]: Could not fetch npm data for ${failed} package(s) of ${path} (${firstError?.message}), cached data is used where available${hint}`,
    );
  }
}

/** Loads a report for the generated discovery.js config and adds npm data and recommendations */
export async function loadReport({
  path,
  rsdoctor,
  esbuild,
  compare,
  offline,
}: LoadReportOptions) {
  const data = require(path);
  const normalized: BundleReport = rsdoctor
    ? transformRSDoctorData(data)
    : esbuild
      ? transformEsbuildMetafile(data, path)
      : data;
  await addNpmMetadata(normalized, path, offline);
  const report = withRecommendations(normalized);
  if (!compare) {
    return report;
  }
  // Normalized first: the "before" report can be in another format (rsdoctor, esbuild)
  const before = prepareReport(require(compare), compare, true);
  await addNpmMetadata(before, compare, offline);
  return withComparison(report, before, compare);
}

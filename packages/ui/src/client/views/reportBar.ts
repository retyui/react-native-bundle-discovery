import type helpers from "../queryHelpers";
import { escapeHTML, formatBytes, formatPercent } from "./_html";

type Summary = ReturnType<typeof helpers.reportSummary>;

const PLATFORM_NAMES: Record<string, string> = {
  ios: "iOS",
  android: "Android",
  web: "Web",
  macos: "macOS",
  windows: "Windows",
};

function platformName(platform: string) {
  return (
    PLATFORM_NAMES[platform] ??
    platform.charAt(0).toUpperCase() + platform.slice(1)
  );
}

function chip(text: string, kind: string, title?: string) {
  const titleAttr = title ? ` title="${escapeHTML(title)}"` : "";
  return `<span class="rb-chip rb-chip-${kind}"${titleAttr}>${text}</span>`;
}

// Only a wrong build setup is loud: it makes every size in the report misleading
function renderBuild(s: Summary) {
  const chips = [
    // Metro is the default, so only other bundlers are shown
    s.kind && s.kind !== "metro"
      ? chip(escapeHTML(s.kind), "platform", "Report kind")
      : "",
    s.platform ? chip(escapeHTML(platformName(s.platform)), "platform") : "",
  ];
  if (s.dev === true) {
    chips.push(
      chip(
        "Dev bundle",
        "warn",
        "__DEV__ is true: the bundle has dev-only code, so sizes are bigger than in production. Build with --dev false.",
      ),
    );
  } else if (s.dev === false) {
    chips.push(chip("Production", "ok", "__DEV__: false"));
  }
  if (s.minify === false) {
    chips.push(
      chip(
        "Not minified",
        "warn",
        "Minify is off: sizes are bigger than in a release build. Build with --minify true.",
      ),
    );
  } else if (s.minify === true) {
    chips.push(chip("Minified", "ok", "Minify: true"));
  }
  return `<div class="rb-build">${chips.join("")}</div>`;
}

function renderSize(s: Summary) {
  const sourceShare = s.totalSize ? s.sourceSize / s.totalSize : 0;
  const nodeModulesShare = s.totalSize ? s.nodeModulesSize / s.totalSize : 0;
  const title = `Your code: ${formatBytes(s.sourceSize)}\nnode_modules: ${formatBytes(s.nodeModulesSize)}`;
  return `
    <div class="rb-size" title="${escapeHTML(title)}">
      <b class="rb-total">${formatBytes(s.totalSize)}</b>
      <span class="rb-split">
        <span class="rb-split-own" style="width:${(sourceShare * 100).toFixed(2)}%" title="${escapeHTML(`Your code: ${formatBytes(s.sourceSize)} (${formatPercent(sourceShare)})`)}"></span>
        <span class="rb-split-nm" style="width:${(nodeModulesShare * 100).toFixed(2)}%" title="${escapeHTML(`node_modules: ${formatBytes(s.nodeModulesSize)} (${formatPercent(nodeModulesShare)})`)}"></span>
      </span>
      <span class="rb-legend">
        <span><i class="rb-dot rb-dot-own"></i>Your code ${chip(formatPercent(sourceShare), "own")}</span>
        <span><i class="rb-dot rb-dot-nm"></i>node_modules ${chip(formatPercent(nodeModulesShare), "nm")}</span>
      </span>
    </div>`;
}

// "Sep 5, 20:08", the year only when it is not the current one
function formatDate(date: Date) {
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year:
      date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function toDate(value: number | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function renderDate(s: Summary) {
  const built = toDate(s.date);
  const npm = toDate(s.npmDate);
  const parts = [];
  if (built) {
    parts.push(
      `<span title="${escapeHTML(built.toISOString())}">Built ${escapeHTML(formatDate(built))}</span>`,
    );
  }
  if (npm) {
    parts.push(
      `<span title="${escapeHTML(`Publish dates, deprecated and outdated packages are from the npm registry as of ${npm.toISOString()}`)}">npm data ${escapeHTML(formatDate(npm))}</span>`,
    );
  }
  return parts.length ? `<div class="rb-date">${parts.join(" · ")}</div>` : "";
}

discovery.view.define("report-bar", (el, _config, data) => {
  const summary = data as Summary | null;
  if (!summary) return;
  (el as HTMLElement).innerHTML =
    renderBuild(summary) + renderSize(summary) + renderDate(summary);
});

---
"react-native-bundle-discovery": minor
"react-native-bundle-discovery-ui": minor
"react-native-bundle-discovery-cli": minor
---

npm data (publish date, deprecation, latest version) is now fetched when a report is opened by the UI (`server`, `build`) and the CLI (`analyze`, `compare`), not when the bundle is built. It's cached for a day in `~/.cache/react-native-bundle-discovery`, so old reports show up-to-date deprecated and outdated packages, and Expo builds (`expo export:embed` force-exits Metro) get this data too. Add `--offline` to use only the cache. The serializer option `fetchPackagesMetadata` is deprecated and does nothing.

---
"react-native-bundle-discovery-ui": patch
"react-native-bundle-discovery-cli": patch
---

npm data cached by one process (e.g. `analyze` and `build` running in parallel) is no longer lost when another process writes the cache at the same time. The cache is now one file per package version in `~/.cache/react-native-bundle-discovery/npm-metadata-v2`, so npm data is fetched once more after the update.

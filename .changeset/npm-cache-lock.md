---
"react-native-bundle-discovery-ui": patch
"react-native-bundle-discovery-cli": patch
---

npm data cached by one process (e.g. `analyze` and `build` running in parallel) is no longer lost when another process writes the cache file at the same time.

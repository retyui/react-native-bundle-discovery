---
"react-native-bundle-discovery-ui": patch
"react-native-bundle-discovery-cli": patch
---

Packages skipped after a few failed npm registry requests are fetched again when a request still in flight succeeds, and the "npm registry looks unreachable" hint is only shown when it still is.

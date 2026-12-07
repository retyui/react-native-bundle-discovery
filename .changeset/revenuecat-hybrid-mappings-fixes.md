---
"react-native-bundle-discovery-ui": patch
"react-native-bundle-discovery-cli": patch
---

Fix the "Exclude RevenueCat web SDK from native bundles" recommendation: keep an existing `resolveRequest` in the suggested `metro.config.js` snippet, and show it only for Metro reports (including rnx-kit esbuild metafiles and older reports without `kind`), not for Re.Pack, Rollipop or rsdoctor reports.

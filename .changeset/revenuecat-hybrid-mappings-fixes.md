---
"react-native-bundle-discovery-ui": patch
"react-native-bundle-discovery-cli": patch
---

Fix the "Exclude RevenueCat web SDK from native bundles" recommendation: keep an existing `resolveRequest` in the suggested `metro.config.js` snippet, show it only for Metro reports, and count `@revenuecat/purchases-js` in the savings.

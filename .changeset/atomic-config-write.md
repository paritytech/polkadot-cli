---
"polkadot-cli": patch
---

Running several `dot` commands in parallel on a fresh install no longer fails now and then with "Unexpected end of JSON input". The config and accounts files are now written in one step, so another `dot` process never reads a half-written file.

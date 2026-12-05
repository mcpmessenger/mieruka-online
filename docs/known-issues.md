# Known issues (mieruka-online)

## Browser Use installed-set checksum differs between runner images

- **Seen:** 2026-12-05.
- **What:** two runner images pin the same `browser-use==1.0.9`, but the checksum of the installed Python package set (`pip freeze`, recorded as `versions.browserUse.freezeSha256`) differs:
  - `ami-0812429caa19108ee` (commit d7e75d1): `b9a4a3f144d88b9ddc33f4b4f1f466a8a5adc84016554047e96e098c646b20b9`
  - `ami-093b2c9fe77fbaa23` (commit c325910): `b8afa904b861a41992910667f3c22722405bcfb578befeed2f9a310e2e9e51d4`
- **Cause:** `infra/box/build.sh` pins browser-use, tiktoken and websockets, but not the rest of the dependency set, so a transitive dependency resolved to a different version between the two builds.
- **Effect on results:** none hidden. Every hosted receipt records the checksum of the image it ran on, so two Browser Use receipts can be compared on it.
- **Fix:** pin the full dependency set (a lock file with hashes, installed with `--require-hashes`) at the next image build.

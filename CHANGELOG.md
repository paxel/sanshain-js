# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).


## [2.8.0]

### Added
- A provide sends the git branch it was built from (`--branch`, `SANSHAIN_BRANCH`, else the CI runner or the repository's git `HEAD`) and the target branch of its pull or merge request ([sanjs-1010](https://github.com/paxel/sanshain-js/issues/28)).
- Every require sends the hash of the `requires` section, so Sanshain Service 2.18.0 numbers the Consumer's require-set versions ([sanjs-1010](https://github.com/paxel/sanshain-js/issues/28)).
- A service before 2.18.0 that refuses the branch or the hash gets the call again without it, with a warning ([sanjs-1010](https://github.com/paxel/sanshain-js/issues/28)).

### Changed
- The GitHub Action runs `sanshain@2.7.1` (it ran 2.7.0) ([sanjs-1004](https://github.com/paxel/sanshain-js/issues/16)).

### Internal
- axios 1.21.0 → 1.21.1, commander 15.0.0 → 15.1.0 ([sanjs-1009](https://github.com/paxel/sanshain-js/issues/26)).
- eslint 10.14.0 → 10.16.0, prettier 3.9.10 → 3.10.1, typescript-eslint 8.72.1 → 8.74.0, @types/node 22.20.5 → 22.20.7; TypeScript stays 6.0.3, since ts-jest and typescript-eslint accept nothing newer ([sanjs-1009](https://github.com/paxel/sanshain-js/issues/26)).
- Workflow actions: paxel/gates v1.2.0 → v1.4.1, ossf/scorecard-action v2.5.0 → v2.6.0, github/codeql-action v4.39.3 → v4.39.5 ([sanjs-1009](https://github.com/paxel/sanshain-js/issues/26)).

---

Historical changes have been moved to [OLDER_CHANGES.md](OLDER_CHANGES.md).

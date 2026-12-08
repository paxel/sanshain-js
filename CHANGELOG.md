# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).


## [2.10.0]

### Added
- A `requires` entry's `outputFile` names the file the require writes inside `outputDirectory`, so adding an endpoint no longer renames it ([sanjs-1013](https://github.com/paxel/sanshain-js/issues/34)).

### Changed
- Two `requires` entries that write the same file are refused when `sanshain.yaml` is read, naming both; before, the later one overwrote the earlier ([sanjs-1013](https://github.com/paxel/sanshain-js/issues/34)).

---

Historical changes have been moved to [OLDER_CHANGES.md](OLDER_CHANGES.md).

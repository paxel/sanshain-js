# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).


## [2.11.0]

### Added
- A provide refused because it breaks without a new major, or changes an immutable GA, prints on stderr, after the error, what breaks and how to keep it compatible, from Sanshain Service 2.22.0 ([sanjs-1014](https://github.com/paxel/sanshain-js/issues/38)).
- `sanshain compatibility` prints that report for the local specs without providing them, and exits 1 when Sanshain would refuse one, unless best effort ([sanjs-1014](https://github.com/paxel/sanshain-js/issues/38)).

---

Historical changes have been moved to [OLDER_CHANGES.md](OLDER_CHANGES.md).

# FastDownload 1.1.1 — Bundled aria2 Dependencies and Licenses

## Release identity

- FastDownload release version: `1.1.1`
- Product: FastDownload-patched aria2 1.37.0 (`aria2c.exe` / installer `payload/aria2c.exe`)
- Upstream source: `aria2/aria2` tag `release-1.37.0`, commit `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a`
- Core patch: `../artifacts/phase1244-core-fix.patch`
  - SHA-256: `3400405501a60da7cff5222b895870717046eb0316401745485ed0985ad03c79`
- Binary SHA-256: `79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389`
- Binary size: `11346432` bytes
- Signature: `NotSigned` (no code-signing certificate available; no purchase, no self-signed/trusted fake)
- Build metadata: `build-info.txt`

## Runtime DLL dependencies

The executable is statically linked for all non-system libraries. Imported DLLs (verified with
`llvm-objdump -p`) are Windows system DLLs only:

`ADVAPI32.dll`, `bcrypt.dll`, `CRYPT32.dll`, `IPHLPAPI.DLL`, `KERNEL32.dll`, `msvcrt.dll`,
`Secur32.dll`, `SHELL32.dll`, `USER32.dll`, `WS2_32.dll`, `WSOCK32.dll`.

No MSYS2, Clang64, MinGW or OpenSSL runtime DLL installation is required for ordinary users.

## Feature parity vs official Windows x64 1.37.0

| Capability | Official 1.37.0 | Phase 12.4.5 RC |
|---|---|---|
| HTTP / HTTPS | Yes | Yes (WinTLS/Schannel) |
| FTP / SFTP | Yes / Yes | Yes / Yes (libssh2 1.11.1) |
| BitTorrent / DHT | Yes | Yes |
| Metalink | Yes (expat) | Yes (expat) |
| JSON-RPC / XML-RPC | Yes | Yes |
| WebSocket RPC | Yes (bundled wslay) | Yes (bundled wslay 1.1.1) |
| Async DNS | Yes (c-ares) | Yes (c-ares 1.34.9) |
| GZip | Yes (zlib) | Yes (zlib 1.4) |
| Multi-connection segmentation / resume | Yes | Yes |
| IPv4 / IPv6 | Yes | Yes |
| Non-system DLL dependencies | None | None |

Library versions differ from the official release (newer MSYS2 packages): official used zlib 1.3,
expat 2.5.0, sqlite3 3.43.1, GMP 6.3.0, c-ares 1.19.1, libssh2 1.11.0; this RC uses zlib 1.4,
expat 2.11.0, sqlite3 3.55.0, GMP 6.3.0, c-ares 1.34.9, libssh2 1.11.1. The compiler is
MinGW-w64 GCC 16.2.0 (MSYS2) instead of the official Linux-hosted MinGW-w64 GCC 10 cross compiler.
Both target `x86_64-w64-mingw32` and MSVCRT (`msvcrt.dll`).

## Statically linked components and licenses

| Component | Version | License | License bundle |
|---|---|---|---|
| aria2 | 1.37.0 + Phase 12.4.4 patch | GPL-2.0-or-later | `licenses/aria2/COPYING`, `licenses/aria2/LICENSE.OpenSSL` |
| wslay (bundled in aria2) | 1.1.1 | MIT | `licenses/wslay/COPYING` |
| expat | 2.11.0 | MIT | `licenses/expat/COPYING` |
| SQLite | 3.55.0 | Public Domain | `licenses/sqlite/LICENSE` |
| zlib | 1.4 | zlib | `licenses/zlib/LICENSE` |
| GNU MP (GMP) | 6.3.0 | LGPL-3.0-or-later OR GPL-2.0-or-later | `licenses/gmp/LGPL-3.0.txt`, `licenses/gmp/COPYING3`; see `https://gmplib.org/manual/Copying` |
| c-ares | 1.34.9 | MIT | `licenses/c-ares/LICENSE.md` |
| libssh2 | 1.11.1 | BSD-3-Clause-style license | `licenses/libssh2/COPYING` |
| OpenSSL (pulled statically via libssh2) | 4.1.1 | Apache-2.0 (per package `LICENSE`) | `licenses/openssl/LICENSE` |
| GCC / libstdc++ runtime | 16.2.0 | GPL-3.0-or-later WITH GCC Runtime Library Exception | `licenses/gcc/COPYING3`, `licenses/gcc/COPYING.RUNTIME` |
| libwinpthread | 14.0.0 | MIT/BSD-style | `licenses/winpthread/COPYING` |

License notes:

- The binary is linked with GPL-2.0-or-later aria2 and GPL-3.0 runtime library exception components.
  Any redistribution of this candidate must include the corresponding source or a valid written offer,
  the Phase 12.4.4 patch, and all applicable license notices. No GitHub release or distribution is
  performed in this phase.
- The GMP bundle includes the LGPL-3.0 text (`licenses/gmp/LGPL-3.0.txt`) and GPL-3.0 text
  (`licenses/gmp/COPYING3`) covering its dual-license choice.
- OpenSSL is statically pulled by the MSYS2 libssh2 package (its pkg-config `--static` dependency
  includes `-lcrypto`); `licenses/openssl/LICENSE` is included.
- No code from third-party download managers (FluxDown, Gopeed, Motrix, Prism, XZDM) was copied.

## Phase 12.4.6 收口补充

- 依赖安全审查与 OSV 查询记录：`DEPENDENCY-SECURITY.md`、`logs/osv-query-results.txt`、`logs/pacman-integrity.txt`。
- 机器可读 SBOM（CycloneDX 1.5）：`sbom.cdx.json`。
- 对应源码、补丁、构建脚本与 GPL/依赖交付说明：`SOURCE-AND-BUILD.md`、`source/aria2-1.37.0-fastdownload-phase1244.tar.gz`、`patches/`。
- 可重复构建验证：`logs/repro-build-result.txt`；`build-phase1245-rc-mingw64.sh` 支持 `FD_LDFLAGS` 与 `FD_STRIP_PRESERVE_DATES`。


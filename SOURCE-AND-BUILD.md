# FastDownload 1.1.1 — 对应源码、构建脚本与 GPL/依赖交付说明

## 1. 发布身份

- FastDownload 正式发布版本：`1.1.1`（随 Windows 安装包 `FastDownload-1.1.1-windows-x64-installer.zip` 与源码包分发；内部 RC 证据/日志不进入公开包）
- 产品：`FastDownload-patched aria2 1.37.0`（`aria2c.exe` / 安装包 `payload/aria2c.exe`）
- 上游：`aria2/aria2` tag `release-1.37.0`，commit `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a`
- 修改补丁（SHA-256）：
  - `patches/phase1244-core-fix.patch`：`3400405501a60da7cff5222b895870717046eb0316401745485ed0985ad03c79`
  - `patches/phase1244-all.patch`：包含核心修复、Content-Disposition 百分号解码、构建 shim 与测试运行器调整（SHA-256 `4376f737a5a231882c83cbe9c025d6aeb976baabbd882bcdffc2750d1c7269ee`）
  - `patches/phase1244-build-harness.patch`：测试筛选运行器
- 候选二进制 SHA-256：`79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389`
- 二进制大小：`11346432` 字节；签名状态：`NotSigned`（无合法代码签名证书，未购买、未伪造）
- 许可证：aria2 为 GNU GPL v2 或更高版本（GPL-2.0-or-later），文本见 `licenses/aria2/COPYING`、`licenses/aria2/LICENSE.OpenSSL`

## 2. 对应源码归档

本目录提供完整的、与候选二进制对应的源码归档：

- `source/aria2-1.37.0-fastdownload-phase1244.tar.gz`
- SHA-256：`0D45F4862C06D618BF6A301B55C21B1E4A060F77BA190F0EAA3E04D577E99BE2`
- 内容：`aria2-upstream` 中全部受 Git 跟踪文件的当前工作副本（含 Phase 12.4.4 修复、Content-Disposition 百分号解码修复、`WinTLSContext.h` 构建 shim）、`FASTDOWNLOAD-PATCHES/`（全部补丁）、`build-phase1245-rc-mingw64.sh`（Windows 构建脚本）。本地修复提交：`130e5ccae4377cc701aa8285548261652704861f`、`995b5fa29d9671287716b70dfe453874535c3ab8`。
- 说明：源码归档按“已修改的工作树”打包，可直接用于构建；上游 `02f2d0d...` 加全部补丁也可得到等价源码。

## 3. Windows x64 构建步骤

工具链：MSYS2 MinGW-w64 `mingw-w64-x86_64-gcc 16.2.0-7`、binutils 2.47-5、make 4.4.1-3。

依赖包（MSYS2 `mingw64` 仓库，经 `pacman -Qkk` 校验无文件变更）：
expat 2.11.0-1、sqlite 3.55.0-1、c-ares 1.34.9-1、libssh2 1.11.1-4、gmp 6.3.0-3、zlib 1.4-3、openssl 4.1.1-2、cppunit 1.15.1-3、pkgconf 1~3.0.11-2、make 4.4.1-3。

构建命令概要：

```bash
export MSYSTEM=MINGW64
export PATH=/usr/bin:/mingw64/bin:$PATH
export CC=/mingw64/bin/gcc CXX=/mingw64/bin/g++
export CFLAGS="-O2 -g0 -mtune=generic"
export CXXFLAGS="-O2 -g0 -mtune=generic -std=c++11"
export CPPFLAGS="-I/mingw64/include -DGMP_STATICLIB"
export PKG_CONFIG=/mingw64/bin/pkg-config
export PKG_CONFIG_LIBDIR=/mingw64/lib/pkgconfig
export PKG_CONFIG_PATH=/mingw64/lib/pkgconfig
ARIA2_STATIC=yes ./configure \
  --host=x86_64-w64-mingw32 --build=x86_64-w64-mingw32 \
  --prefix=/mingw64 --without-included-gettext --disable-nls \
  --with-libcares --without-gnutls --without-openssl --with-sqlite3 \
  --without-libxml2 --with-libexpat --with-libz --with-libgmp \
  --with-libssh2 --without-libgcrypt --without-libnettle \
  --with-cppunit-prefix=/mingw64
# 按 build-phase1245-rc-mingw64.sh 构建 bundled wslay 静态便利库后：
make -C src -j4 aria2c.exe
```

- 可重复构建（链接阶段）：`FD_LDFLAGS=-Wl,--no-insert-timestamp FD_STRIP_PRESERVE_DATES=1 bash build-phase1245-rc-mingw64.sh`；相同目标文件两次独立链接+strip 产物 SHA-256 相同（`60d14b57...`）。（原内部验证日志 `logs/` 不随公开安装包/源码包分发；构建脚本与 SBOM 随包提供，内部证据由维护者另行保留。）
- 全量干净重建（`make -C src clean` 后 `make -j8`，相同 CFLAGS/CXXFLAGS/CPPFLAGS 与 `LDFLAGS=-Wl,--no-insert-timestamp`，`strip -s -p`）得到 `a83f2f37...`；与链接阶段确定性产物 `60d14b57...` 仅差 7 字节：PE `CheckSum`（3 字节）与 `src/FeatureConfig.cc:298` 编译期嵌入的 `__DATE__/__TIME__` 字符串（4 字节，原编译时间 vs 重建时间）；所有节/大小/导入/代码布局逐字节一致。证据：`logs/repro-full-rebuild-result.txt`。
- 跨时间全量字节级可重复：GCC 16.2 实测设置 `SOURCE_DATE_EPOCH`（如 `SOURCE_DATE_EPOCH=1700000000`）会把 `__DATE__/__TIME__` 固定为同一值、两次编译产物 SHA-256 相同；正式发布重建应同时固定 `SOURCE_DATE_EPOCH`、`FD_LDFLAGS=-Wl,--no-insert-timestamp` 与 `FD_STRIP_PRESERVE_DATES=1`（本阶段未改上游 `FeatureConfig.cc` 以保持补丁最小）。
- 当前 RC 由未加 `--no-insert-timestamp` 的相同目标文件链接得到，与默认重链+strip 仅差 PE `TimeDateStamp` 与派生 `CheckSum` 4 字节，见 `logs/repro-build-result.txt`。
- `-DGMP_STATICLIB` 为 MSYS2 静态 GMP 必需；wslay 使用交叉 GCC 静态编译规避 MSYS2 libtool 静态归档问题。

## 4. 依赖许可证与源码获取

完整依赖、版本、许可证文本和漏洞检查见 `DEPENDENCIES.md`、`DEPENDENCY-SECURITY.md`、`sbom.cdx.json` 与 `licenses/`。

- GPL/LGPL 组件（aria2、GMP 双许可、GCC Runtime Library Exception）：
  - 本项目发布的二进制是 GPL-2.0-or-later 的修改版 aria2；任何再分发必须同时附带本源码归档/补丁/构建脚本及许可证文本，或提供有效的书面源码获取要约。
  - FastDownload 1.1.1 发布包内已包含 `source/`、`patches/`、`build-phase1245-rc-mingw64.sh` 与 `licenses/`，随 Windows 安装包与源码包一并交付；公开源码仓库/发布页面未在本阶段更新，若后续需要公开托管源码归档或创建 Release，须另行授权，不得以未更新的远端仓库替代随包提供的 GPL 源码材料。
- 其他依赖源码可从各自上游或 MSYS2 源码包获取：
  - expat <https://github.com/libexpat/libexpat>（MIT）
  - SQLite <https://www.sqlite.org/copyright.html>（Public Domain）
  - zlib <https://zlib.net/>（zlib license）
  - c-ares <https://c-ares.org/>（MIT）
  - libssh2 <https://libssh2.org/>（BSD-3-Clause-style）
  - OpenSSL <https://www.openssl.org/source/>（Apache-2.0；由 MSYS2 libssh2 静态依赖引入）
  - wslay（aria2 bundled，MIT）<https://github.com/tatsuhiro-t/wslay>
  - GCC/libstdc++/libwinpthread：MSYS2 GCC 16.2.0 运行时，许可证文本在 `licenses/gcc/`、`licenses/winpthread/`
- 本阶段未复制 FluxDown、Gopeed、Motrix、Prism 等第三方下载器代码。

# FastDownload 1.1.1 依赖与构建安全审查

## 1. 编译器与依赖真实版本

- 编译器：MSYS2 `mingw-w64-x86_64-gcc 16.2.0-7`，目标 `x86_64-w64-mingw32`，MSVCRT；binutils 2.47-5。
- 静态/构建依赖（来自 MSYS2 `mingw64` 官方软件源）：
  - expat 2.11.0-1、sqlite 3.55.0-1、zlib 1.4-3、gmp 6.3.0-3、c-ares 1.34.9-1、libssh2 1.11.1-4、openssl 4.1.1-2、cppunit 1.15.1-3、pkgconf 1~3.0.11-2。
- aria2 源码：tag `release-1.37.0`，提交 `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a`；核心补丁 SHA-256 `3400405501a60da7cff5222b895870717046eb0316401745485ed0985ad03c79`。
- 来源：MSYS2 `mingw64` 官方软件源安装；`pacman -Qkk` 对上述包校验结果均为 0 个变更文件（内部验证记录由维护者另行保留，不随公开发布包分发）。
- 依赖许可证见 `DEPENDENCIES.md` / `licenses/`，SBOM 见 `sbom.cdx.json`。

## 2. 已知漏洞检查

- 2026-12-17T22:31:41Z 对精确版本查询 OSV API（`https://api.osv.dev/v1/query`，ecosystem `OSS-Fuzz`）：
  - expat 2.11.0、sqlite3 3.55.0、openssl 4.1.1、libssh2 1.11.1、c-ares 1.34.9、zlib 1.4、wslay 1.1.1、gmp 6.3.0、aria2 1.37.0 查询时点均返回空结果 `{}`；原始内部验证记录由维护者另行保留，不随公开包分发。
- 限制：OSV 查询仅覆盖该数据源在查询时点的公开通告；MSYS2 包可能比 OSS-Fuzz 数据库记录更新，发布前应在正式发布周期再次复核安全通告。

## 3. 兼容性与体积解释

- RC 导入仅 Windows 系统 DLL；不需要 MSYS2/Clang64/OpenSSL DLL。
- 官方 1.37.0 为 5,649,408 字节，RC 为 11,346,432 字节。体积增加主要来自静态链接新版 GCC 16.2 libstdc++/libgcc/libwinpthread 以及 MSYS2 libssh2 静态依赖的 OpenSSL 加密库；官方使用 GCC 10 且 libssh2 采用 WinCNG，不静态包含 OpenSSL。
- 功能对等：两者 `--version` 的 Enabled Features 行一致；RC 额外显式验证了 WebSocket RPC 可用。

## 4. 可重复构建说明

- 构建脚本：`build-phase1245-rc-mingw64.sh`（随安装包/源码包提供）。
- 已核实：使用同一批目标文件重新链接并 strip 后，与已发布 RC `aria2c.exe` 仅差 4 个字节：PE COFF `TimeDateStamp`（偏移 136–139）与随之变化的 PE 可选头 `CheckSum`（偏移 216–219）；其余代码、数据、导入表与布局逐字节一致。原因是 GNU ld 默认写入链接时间，且 `strip -s` 默认会把 `TimeDateStamp` 更新为 strip 时间。
- 已加入可选可重复构建开关：`FD_LDFLAGS=-Wl,--no-insert-timestamp FD_STRIP_PRESERVE_DATES=1`。在相同目标文件上执行两次独立链接+strip，产物 SHA-256 完全相同（`60d14b57f1a67462c075210b51631805a6fd1d795d3579476f17319f2066e20d`，11,346,432 字节，PE 时间为 1970-01-01），证明在固定工具链下链接阶段字节级可重复。当前 1.1.1 候选 RC 的 SHA-256 为 `79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389`（在相同工具链下增量重编译 `util.cc` 后链接并 strip 得到；确定性链接选项仍保留在构建脚本中）。
- 全量干净重建验证（`make clean` + `make -j8` + 同 flags + `strip -s -p`）：得到 `a83f2f37...`，与上述确定性重链产物仅差 7 字节——PE `CheckSum`（3 字节）与 `src/FeatureConfig.cc:298` 编译期嵌入的 `__DATE__/__TIME__`（4 字节）；代码节/大小/导入/布局完全一致。GCC 16.2 实测支持 `SOURCE_DATE_EPOCH`（固定为 1700000000 时两次编译 `__DATE__/__TIME__` 相同且产物 SHA-256 相同）；跨时间全量字节级重建需同时固定 `SOURCE_DATE_EPOCH`、`FD_LDFLAGS` 与 `FD_STRIP_PRESERVE_DATES`。
- 原始内部验证日志由维护者另行保留，不随公开发布包分发。
- `-DGMP_STATICLIB` 为 MSYS2 静态 GMP 必需；bundled wslay 使用交叉 GCC 手工编译静态便利库，规避 MSYS2 libtool 的静态归档命令问题。
- 候选未签名（NotSigned）；未购买证书、未伪造签名。

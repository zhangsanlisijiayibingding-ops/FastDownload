# 未签名二进制说明（NotSigned）

FastDownload 1.1.1 正式 Windows 安装包包含的 aria2 修复版二进制 `aria2c.exe`（FastDownload-patched aria2 1.37.0 + Phase 12.4.4 write-cache/`changeUri` 生命周期修复 + Content-Disposition 百分号编码解码修复）**未进行代码签名**（Authenticode 状态 `NotSigned`，`install-manifest.json` 中 `aria2Signed=false`）。

- 用户已接受未签名风险；本项目不购买证书、不伪造签名，也不提供代码签名证书。
- 来源与完整性校验依赖以下发布材料，而不是证书链：
  - 固定二进制 SHA-256：`79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`
  - 核心修复补丁 `patches/phase1244-core-fix.patch` SHA-256：`3400405501A60DA7CFF5222B895870717046EB0316401745485ED0985AD03C79`（完整补丁 `patches/phase1244-all.patch`：`4376F737A5A231882C83CBE9C025D6AEB976BAABBD882BCDFFC2750D1C7269EE`）
  - 对应源码归档 `source/aria2-1.37.0-fastdownload-phase1244.tar.gz` SHA-256：`0D45F4862C06D618BF6A301B55C21B1E4A060F77BA190F0EAA3E04D577E99BE2`（GPL v2+ 源码与上游 release-1.37.0 提交 `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a` + 本地修复提交 `130e5ccae4377cc701aa8285548261652704861f`、`995b5fa29d9671287716b70dfe453874535c3ab8`）
  - 安装器自身的 `ReleaseAria2CandidateSha256`/`ReleaseAria2PatchSha256` 固定校验：正式安装器在替换前校验候选与补丁哈希，不匹配即拒绝；正式安装器拒绝 `-Aria2Candidate*` 测试覆盖参数。
  - 发布包整体校验见发布目录的 `SHA256SUMS.txt`。
- Windows 可能对未签名可执行文件显示 SmartScreen 提示；运行前请用 SHA-256 核对来源。第三方再分发必须遵守 GPL v2+ 等许可证并提供对应源码/书面要约（见 `SOURCE-AND-BUILD.md`、`THIRD_PARTY_LICENSES.md`、`licenses/`）。
- 本说明不构成对二进制安全性的担保；请仅从可信渠道获取完整的 FastDownload 1.1.1 发布包与 `SHA256SUMS.txt`。

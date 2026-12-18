# 未签名二进制说明（NotSigned）

FastDownload 1.1.0 正式 Windows 安装包包含的 aria2 修复版二进制 `aria2c.exe`（FastDownload-patched aria2 1.37.0 + Phase 12.4.4 write-cache/`changeUri` 生命周期修复）**未进行代码签名**（Authenticode 状态 `NotSigned`，`install-manifest.json` 中 `aria2Signed=false`）。

- 用户已接受未签名风险；本项目不购买证书、不伪造签名，也不提供代码签名证书。
- 来源与完整性校验依赖以下发布材料，而不是证书链：
  - 固定二进制 SHA-256：`094F77495F474929C19902EFA0CBF4406EDF3331CF51FD1A363DBC5713592864`
  - 核心修复补丁 `patches/phase1244-core-fix.patch` SHA-256：`2F35C9A39D15AA2B6E2EA954CFA6CCA0AB72F6C964DE90D584A158C7D61F32FF`（完整补丁 `patches/phase1244-all.patch`：`9FF15C563E85E4EEFE5C83C3EB225F7F9114B42FFD5C34D2E9395A0486886A1D`）
  - 对应源码归档 `source/aria2-1.37.0-fastdownload-phase1244.tar.gz` SHA-256：`E1ACF79A077695C86CF8A192A3B3C01B923BE9AFA7444E3F7ECE38E4F4609B1B`（GPL v2+ 源码与上游 release-1.37.0 提交 `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a` + 本地修复提交 `130e5ccae4377cc701aa8285548261652704861f`）
  - 安装器自身的 `ReleaseAria2CandidateSha256`/`ReleaseAria2PatchSha256` 固定校验：正式安装器在替换前校验候选与补丁哈希，不匹配即拒绝；正式安装器拒绝 `-Aria2Candidate*` 测试覆盖参数。
  - 发布包整体校验见发布目录的 `SHA256SUMS.txt`。
- Windows 可能对未签名可执行文件显示 SmartScreen 提示；运行前请用 SHA-256 核对来源。第三方再分发必须遵守 GPL v2+ 等许可证并提供对应源码/书面要约（见 `SOURCE-AND-BUILD.md`、`THIRD_PARTY_LICENSES.md`、`licenses/`）。
- 本说明不构成对二进制安全性的担保；请仅从可信渠道获取完整的 FastDownload 1.1.0 发布包与 `SHA256SUMS.txt`。

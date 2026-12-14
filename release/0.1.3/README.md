# WDB Windows Server 0.1.3

2026-12-14 生成并在 Windows 11 Pro x64 Build 28000 上验证。安装器可直接覆盖升级。详见[安装指南](../../docs/WINDOWS-INSTALLERS.md)和[设备身份与配置恢复方案](../../docs/SERVER-CONFIG-RECOVERY.md)。

| Node | FFmpeg | 安装器 |
| --- | --- | --- |
| 内置 24.15.0 | 无 | [with-node-no-ffmpeg](wdb-server-0.1.3-windows-x64-with-node-no-ffmpeg-setup.exe) |
| 内置 24.15.0 | 有 | [with-node-with-ffmpeg](wdb-server-0.1.3-windows-x64-with-node-with-ffmpeg-setup.exe) |
| 系统级 Node 22 及以上 | 无 | [external-node-no-ffmpeg](wdb-server-0.1.3-windows-x64-external-node-no-ffmpeg-setup.exe) |
| 系统级 Node 22 及以上 | 有 | [external-node-with-ffmpeg](wdb-server-0.1.3-windows-x64-external-node-with-ffmpeg-setup.exe) |

四种组合都支持 Windows 原生无声录屏。没有合规系统 Node 的机器可选择内置 Node。安装前请核对 [SHA256SUMS.txt](SHA256SUMS.txt)。

## 验证记录

- 构建 ID 为 `server-013-78ab90f`，源码为 `78ab90fba9aeaca7bf9f4b1e1f670ac3f1756477`，构建时工作区干净。交付提交另含本目录。四份最终安装器独立检查 Authenticode 均为 Valid，均含时间戳。交付目录与实际受测文件的 SHA-256 一致。
- 自动化回归通过 203 项，失败 0 项，跳过 22 项。四种构建目录均独立验证配置损坏恢复、HTTPS、原配对客户端及桌面助手。
- 本机从 0.1.2 外部 Node 无 FFmpeg 版开始，依次覆盖安装表中第 1、2、4、3 种组合。逐次核对服务状态、客户端原配对、身份、证书、网络参数、桌面助手、Node 绑定及 FFmpeg 包含情况。第二次安装前创建 147 个空字节的损坏配置，升级成功并原样归档。最终再次以普通用户检查原配对 CLI 和交互通道打开、关闭。
- 本轮未做 Windows 10 实机、全新系统安装、跨机部署或强制断电验证。测试结果不代表已确认历史配置损坏的物理原因。

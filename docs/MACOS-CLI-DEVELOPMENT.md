# macOS 客户端回归交接

在 macOS 真实终端使用 Node.js 22 或以上版本和独立配置目录，记录 macOS、Node、客户端及服务端源码版本。运行 `npm run test:client` 以及 `node --test tests/log-compat.test.js tests/log-follow.test.js tests/task-pagination.test.js`。回环夹具需要 OpenSSL。跨机验证使用获准连接的 Windows 测试服务和专用测试文件。

| 组合 | 核对项 |
| --- | --- |
| 旧 CLI 0.1.0 至 0.1.3 与新服务 | 无参数列表保留历史，按 ID 查询中文输出，文件跟踪收到增量。断开后查询任务，核对转发半关闭。 |
| 新 CLI 与旧服务 | 日志自动回退轮询，显式分页提示能力不可用，普通列表仍能使用。 |
| 新 CLI 与新服务 | 取两页摘要并核对无重复，服务重启后旧游标失效。文件分次写入 UTF-8 和 UTF-16LE，轮换、截断后核对事件。按 Ctrl+C 后检查最终 NDJSON、监听器释放及服务端任务数。 |

使用 [CLI 命令](CLI.md) 和 [协议说明](TASKS-AND-LOGS.md)。Windows 回环测试不能替代 macOS 信号、终端及跨机网络验收。不要保存真实业务日志、配对凭据或用户桌面图像。

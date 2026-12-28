# v1 任务分页、调度和日志跟踪

在已配对的 HTTPS 连接上调用 `GET /v1/health`。协议版本仍为 1，能力按字段协商，不能用 CLI 版本号推断。各请求使用原有证书固定、设备标识校验及客户端授权。使用方法见 [CLI 指南](CLI.md)。

## 任务查询

- 仅在 `taskPagination: true` 时使用 `GET /v1/tasks?limit=50&cursor=...`。第一页省略 cursor。只传 cursor 时默认 50 条。limit 取 1 至 200 的整数，摘要数组按 1 MiB 预算提前分页。
- `data.tasks` 返回当前客户端的 ID、操作、状态、时间、产物数量和 `detailsOmitted: true`。通过 `GET /v1/tasks/<id>` 取回完整结果。请将 `data.nextCursor` 原样传回，直到值为 null。
- 游标绑定客户端与本次服务进程，按受理序号向前查找。重启后按创建时间和 ID 重建序号。新增、删除或终态更新不会造成跨页重复。状态取查询当时的值。收到 `INVALID_CURSOR` 后从头查询。
- 无参数的 `GET /v1/tasks` 继续返回原有列表，超出 v1 容量时保留原有摘要降级。新 CLI 请求分页而旧服务无此能力时，本地返回 `FEATURE_UNAVAILABLE`。

## 调度与取消

普通任务最多在途 32 个，每客户端 16 个，受理中的请求体合计最多 32 MiB。同时执行的上限分别为全局 8 个、单客户端 4 个。其中命令类和桌面读取类各 4 个，安装类、桌面动作类和录屏启动各 1 个。停止录屏额外保留 1 个执行名额，目标必须属于当前客户端。健康检查、任务查询、心跳和取消不走任务队列。

按受理顺序选择有可用名额的任务。等待时保持 `accepted`，实际执行时转 `running`，服务端超时预算包含排队。取消或排队超时不会启动操作。桌面动作与录屏控制不排队。超载返回 HTTP 429 和 `RESOURCE_LIMIT`。服务端先查重，再判断容量。对于结果未知的有副作用操作，按原任务 ID 查询，避免重复提交。

## 日志订阅

仅在 `logFollow: true` 时发送 `POST /v1/logs/follow`。请求体最多 64 KiB。例如以下请求会跟踪测试文件。

```json
{"op":"logs.file","args":{"path":"C:\\Example\\test.log","limitBytes":65536},"intervalMs":1000}
```

支持 `logs.file` 和 `logs.events`。参数沿用单次读取接口，文件跟踪按字节窗口读取，忽略 lines。响应为 `text/event-stream`，`event: log` 的 data 使用 v1 信封，载荷的 kind 为 `content`、`rotated`、`truncated`、`event`、`gap` 或 `page_available`。content.offset 是源文件中的起始字节位置。首批 Windows 事件按给定 offset 取历史页，后续跟踪最新记录。过滤后没有匹配消息也推进 RecordId。若可见最新 ID 倒退或新记录超过窗口则提示缺口。错误通过 HTTP 或流内 `event: error` 返回。

每客户端最多 4 条，全局 16 条。订阅不创建持久任务，不延长输入控制租约。写入阻塞时暂停读取，30 秒仍未排空则释放。断线、撤销和服务关闭会结束订阅。旧服务继续使用轮询。该接口不提供持久消费位置或自动重放。

# 借展藏品状态交接台

展出馆记录借展物件的入馆和撤展状态。任一必测部位的变化超出约定容差时，出借机构须先复核，实物才能归还。系统同时保存原始检查包、处理记录和已签发的馆际凭据，收件方可在离线环境查看并核对。

## 本地启动

需要 Node.js 22.15 或更新的 Node.js 22 版本。装好锁定依赖后执行 `npm test`，或执行 `npm run build && npm run demo` 体验完整流程。演示用虚构场馆和借展记录，在回环地址启动。

将双方约定的 32 字节校验密钥以十六进制形式赋给 `DESK_KEY`，只在受信任的场馆工作人员之间保存。`DESK_DATABASE` 默认为 `collection.sqlite`，`DESK_PORT` 默认为 8080。构建后用 `npm start -- serve` 启动，服务仅监听回环地址。机构和复核员标识由本地操作员登记并确认。

## 借展办理

1. 向 `POST /institutions` 发送 JSON，字段 `id` 和 `displayName` 分别填写机构标识和名称。
2. 在 `POST /instruments` 登记设备机构、仪器编号、校准有效期和值域。字段为 `id`、`institution`、`validFrom`、`validUntil`、`widthMax` 和 `moistureMax`。有效期含起点，排除终点。
3. 在 `POST /loans` 登记借展物件。字段为 `id`、`label`、`owner`、`host`、`createdAt`、`dueAt` 以及 `zones`。每条区域规则包括 `zone`、`metric`（`width` 或 `moisture`）和非负整数 `tolerance`。时间用 Unix 毫秒，宽度用微米，潮湿度用千分之一百分点。
4. 用 `application/octet-stream` 向 `POST /surveys` 上传检查包。每项必测区域和指标恰好出现一次。同一物件的返程检查按实际观察时间递增。原字节重投返回已有记录及该记录当前评价，同编号但字节不同的资料会被拒收。
5. 返程进入隔离时，通过 `POST /surveys/{id}/clearance` 记录出借馆检查员的处置。提供 `reviewer`、`institution`、`evidence` 和 `decidedAt`。决定只作用于最新一次受到隔离的检查，之后重新测量会重新判断。
6. 向 `POST /handoffs` 发送 `id`、`objectId`、`surveyId`、`from`、`to`、`issuedAt` 和 `seal`，收取二进制凭据。发件方是当前保管机构，收件方是出借机构，办理时间介于最后一次有效证据和借期截止之间。相同请求的重试返回相同字节。

`GET /loans/{id}` 显示保管方、检查记录及交接。`GET /loans` 可按阶段 `stage`、期限 `before` 筛选，并使用 `limit` 和排他的物件编号 `after` 翻页。`GET /loans/{id}/history` 可按事件序号查询。到 `/surveys/{id}/packet` 和 `/handoffs/{id}/receipt` 下载原始二进制凭据。

## 离线核验

使用 `npm start -- inspect-survey PACKET` 检查测量包并查看读数。`npm start -- verify RECEIPT` 用 `DESK_KEY` 核验已发交接。双方提供入馆和返程两份测量后，可运行 `npm start -- check-pair RECEIPT ARRIVAL RETURN` 检查两份资料是否支持回执里的比较，发现不一致时退出码为 2。回执通过指纹绑定返程包；单独提供的入馆包以交接方保存的原始资料为准。

## 包格式

包头使用小端序并包含用途、记录数和正文大小，每条内层记录有独立长度。读取时检查总长度、校验值、各个字段的范围和正文剩余字节。检查包的摘要用于发现损坏，交接回执另带带密钥的校验码。无法识别的版本、非 UTF-8 文本、长度矛盾、重复测量和尾部多余字节会被拒绝。协议定义和演示场景中可查询各字段的结构。

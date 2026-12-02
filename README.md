# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。随后演示两个来源的日间范围：一个来源收齐、一个积压，到达发布时刻发布阶段报告并当场确权收齐时段，经审批为积压来源设定补收期限，来源在期限内真实补送合成帧，最后办结完整结算。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- 值班组到达固定发布时刻（区间已结束）即可用 `preview-interim`、`publish-interim` 办理阶段报告，不必等所有来源补完。发布时已收齐的时段当场封存确权，之后到达的消息不能改变该确权；仍未收齐的来源列为部分收件，并注明停止等待时刻（已批补收期限与登记宽限中的先到者）。阶段报告还给出已确权范围的正式统计口径，一经发布即不可变，可用 `interim-proof`、`verify-interim` 独立核对，`interim-reports`、`interim-report` 供查询。
- `grant-extension` 接收 assignment、until、note（审批依据）。值班员在实际获准后为特定等待记录设定有限补收期限；期限不得晚于时段结束后 120 秒的既有采集许可，每个等待记录只受理一次。超过期限的帧一律拒收，等待中的帧按原期限依据拒收并把缺口如实标记为最终缺口。 `extensions` 与 `lane` 可核查原有期限与批准凭据。
- 待补范围全部取得有效依据后，用 `preview-settlement`、`settle-scope` 办理结算，输入为该范围全部阶段报告号与最终摘要 expectChecksum。收齐则 kind 为 complete（可再按 `publish-report` 办理正式完整报告），仍有缺口则 kind 为 deficient 并如实列出。结算核验各阶段确权结果未被后来的消息改变，并载明各来源自阶段报告以来的区别、实际采用的补收期限与审批依据。 `settlement-proof`、`verify-settlement` 可独立核对，`settlements`、`settlement` 供查询；范围办结后不再受理新的阶段报告。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。
 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。

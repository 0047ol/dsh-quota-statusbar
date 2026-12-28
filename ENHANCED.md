# Enhanced · 0.9.3-enhanced.1

社区试用分支，基于 spatxos/dsh-quota-statusbar `09c2b45`，非上游正式发布。保留 MIT 许可与原作者署名。`main` 跟踪原版，`enhanced` 用于组合验证。与上游版本使用相同的插件 ID，不要在同一个配置中同时安装两版。

## 本版变更

- 默认交互状态栏：各指标独立显示，原生图标优先、SVG 后备，使用框架主题、提示和紧凑间距。保留自定义文本模板。进入语音输入时收起，退出后恢复。
- 可隐藏齿轮，从插件设置重新打开。设置内显示当前底栏或最近会话快照；没有数据时只展示布局。钱包字段显隐与齿轮偏好按浏览器保存。
- 统计面板和额度浮层可选本地日历中的一天或连续多天，按宿主本地时间统计，包含首尾两天。范围内数据来自本地记录，不是服务商账单。
- 修复新版 TurnLocation 的轮次关联；本轮参考费用与性能明细移入回复操作行。没有匹配定价时，参考估算可能明显偏离真实费用。
- 在支持的 Web 版本中，原账号页下方附加余额卡片，复用当前模型、已配置供应商或独立 HTTPS JSON 适配器，不改变推理路由。只将适配器明确返回的金额显示为余额，不把无限令牌或套餐百分比当作账户资金。多个来源不做金额合计。

## 边界与验证

- 没有附带任何站点专用读取器、账号配置、私有服务、远程命令或连接信息。自定义地址仅填写你信任的接口。按上游原有规则，查询可能联网；配置凭据前请核实服务商权限与计费方式。
- 本分支面向 DSH Web 0.3.0-rc.4。账号页集成依赖可写的原生插槽条目，操作栏依赖当前宿主布局；宿主结构改变时可能不显示。新设置页文案以中文为主。完整客户端和宿主应一起更新。
- 源码验证：`npm run check`、`npm test`、`npm pack --ignore-scripts`。可在隔离的 DSH Web 配置加载本地包，依次检查快捷开关、单日筛选、回复操作、预览和恢复默认。不要用真实账户进行破坏性测试。

This is an experimental community branch, not an npm release. Use an isolated profile for evaluation. The upstream README describes the original package. Estimates are not invoices; the public build only consumes standard provider snapshots.

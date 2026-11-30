# rainyun-mcp

雨云（RainYun）开放 API 的 MCP 服务。stdio 形式，本地跑，覆盖官方文档里全部 **424 个接口、350 条路径、26 个分组**。

不是把 400 多个接口逐个塞给模型（那会撑爆上下文），而是三个工具走完一条链路：**搜索 → 看定义 → 调用**。

---

## 装它：把下面这段丢给你的 agent

> 复制整段，粘贴到 Claude Code / Cursor / DSH / 任意支持 MCP 的客户端里，让 agent 自己装。

```
帮我从 GitHub 安装一个 MCP 服务器：https://github.com/ZaneMerry/rainyun-mcp

按这个流程做：
1. 选一个长期目录（例如 ~/.mcp/rainyun-mcp 或 D:\mcp\rainyun-mcp），git clone 到那里
2. 进目录跑 npm install --omit=dev
3. 确认 src/index.js 和 openapi.json 都在，node --check src/index.js 能过
4. 把这个 stdio MCP 加到当前客户端的配置里：
   - 命令：node
   - 参数：<克隆目录>/src/index.js
   - 环境变量：RAINYUN_API_KEY=<我的雨云 API Key>
   如果是 Claude Code，用 claude mcp add rainyun --env RAINYUN_API_KEY=... -- node <路径>
   DSH 用户可以跳到 README 的「DSH 插件形态」一节
5. 装完调用一次 search_endpoints（参数 query="服务器"），能把接口列表拉出来就算成功
6. 告诉我装在哪个目录、配置写到了哪个文件

我的雨云 API Key 是：<在这里填，没有就去 https://app.rainyun.com/account/api-key 生成>
```

装完这个 MCP 会带上 `search_endpoints`、`describe_endpoint`、`call_api` 三个工具。

---

## 手动安装

```bash
git clone https://github.com/ZaneMerry/rainyun-mcp.git
cd rainyun-mcp
npm install --omit=dev
```

依赖只有一个：`@modelcontextprotocol/sdk`。

## 客户端配置

**Claude Code**

```bash
claude mcp add rainyun --env RAINYUN_API_KEY=你的key -- node /绝对路径/rainyun-mcp/src/index.js
```

**通用 JSON 配置**（Cursor / Claude Desktop / 其他）

```json
{
  "mcpServers": {
    "rainyun": {
      "command": "node",
      "args": ["/绝对路径/rainyun-mcp/src/index.js"],
      "env": { "RAINYUN_API_KEY": "你的key" }
    }
  }
}
```

**DSH 插件形态**

这个仓库同时是一个 DSH bundle。`dsh/cordis.patch.yml.example` 是模板，复制成 `cordis.patch.yml`，把里面的路径改成你的克隆目录，然后在 profile 的 `package.json` 里用 `link:` 指向这个目录、把包名加进 `bundles` 即可。

---

## 三个工具

| 工具 | 用途 |
| --- | --- |
| `search_endpoints` | 按关键词或分组找接口。支持"服务器/防火墙/续费/发票"这类中文词，也能只按 tag 浏览 |
| `describe_endpoint` | 看某个接口的完整定义：参数必填性、类型、说明、body 字段（含二级嵌套）、以及一条可复制的调用示例 |
| `call_api` | 真正发请求。带 API Key、参数前置校验、路径占位符替换、类型转换、失败重试 |

### call_api 的几个开关

- `path_params`：路径占位符单独传，别拼进 path。`{ "path": "/product/rcs/{id}/", "path_params": { "id": 288267 } }`
- `dry_run`：只看要发什么，不真发。改配置、重启机器之前先跑一次
- `raw`：默认对列表类响应做摘要（id / 名称 / 状态 / IP / 到期 / 价格），传 true 拿完整 JSON
- `timeout_ms`：默认 20000

### 一下午省下来的两个坑

**必填参数不校验就发出去**，拿回一句「输入参数无效」，还得自己猜。现在调用前先对定义检查：

```
缺少必填参数：query:options
GET /product/rcs/ 的必填项：
  query:options（分页、排序及筛选条件的 JSON 字符串，传 {} 使用默认值）
```

**88 个接口不对 API Key 开放**（`x-api-key-enabled: false`，发票、部分账单类都是）。以前调完才知道 403，现在搜索里直接标 `[API Key 不可用]`，调用前就拦住。

## 对话示例

> 我有几台云服务器？
> 日本那台的磁盘用了多少？
> 帮我把 xx 这台续费一个月
> 发票能开吗？

第一条会走 `search_endpoints("服务器 列表")` → `call_api GET /product/rcs/`，拿回一行一台：

```
共 1 条：
  #288267 · RainYun-Za5aTuv7 · running · 154.36.178.217 · 到期 2027-04-03 · ¥42
```

## 说明与限制

- **stdio**，本地进程，没有常驻端口。API Key 只从 `RAINYUN_API_KEY` 读，不写进任何文件。
- 请求固定 TLS 1.2：某些网络环境下 TLS 1.3 握手会被中间设备重置。
- 写操作（重启、重装、删机器、续费）没有二次确认。改之前自己先 `dry_run`。
- 接口定义来自雨云官方 OpenAPI 文档（`openapi.json`，v2.4）。文档更新了，换掉这个文件即可，代码不用动。
- 88 个接口不对 API Key 开放，见上文。

## 目录结构

```
src/index.js          服务本体，读 openapi.json 建索引
openapi.json          雨云官方接口定义（424 ops）
dsh/                  DSH bundle 模板
locale/ icon.svg      DSH 里显示用的元数据
```

## License

MIT

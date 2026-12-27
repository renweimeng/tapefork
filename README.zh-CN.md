# tapefork

把多轮 Agent 跑过的过程录下来，之后在 CI 里回放，**不用再请求模型**。如果只改了中间一步，可以从第 N 步分叉重跑，看看哪个工具调用最先变了。

[English](README.md) · [协议和匹配规则](docs/METHODOLOGY.md) · [MIT](LICENSE)

## 看一次真实的分叉

准备好 Node.js 22.16+，在仓库根目录运行

```sh
node bin/tapefork.js demo
```

打开 **tapefork-demo.html**，点 **Step 02**。原来的 Agent 去查软件包版本，改完以后去查许可证。两条轨迹都由 Qwen3-4B 实际运行录得，示例从两份公开 npm 包的清单快照读取结果。回放全程离线，无需装依赖或填写密钥。

![第 1 步回放耗时 2.9 毫秒。第 2 步从查询版本改为查询许可证，包名也变了。](docs/preview-dashboard.png)

**Tool diff** 显示第一个变化的参数 `$.arguments.pkg`。切到 **Request** 看请求从哪里开始不同，切到 **Usage** 对比每一步的 token 和耗时。

## 回放省下了什么？

一次模型请求算一步。这次分叉的第 1 步没变，因此直接复用已录下的 313 个 token，只向模型发送后面两次请求。下表记录整条命令的耗时，页面上的时间只加总各步骤。

| 本机 CPU 运行 Qwen3-4B Q4 | 模型请求 | 新增输入和输出 token | 命令耗时 |
|---|---:|---:|---:|
| 录制 3 步 | 3 | 922 | 75.35 秒 |
| 关闭模型后回放 | 0 | 0 | 326 毫秒 |
| 从第 2 步分叉 | 2 | 589 | 55.96 秒 |
| 回放分叉轨迹 | 0 | 0 | 357 毫秒 |

这是[一次实测](docs/METHODOLOGY.md)，不含模型启动时间。**回放时工具仍会执行。** 如果工具会写文件或访问外部服务，请换成只读工具或放进隔离环境。

## 接入自己的 Agent

tapefork 会启动本地代理，为 `--` 后面的命令设置 `OPENAI_BASE_URL` 和 `ANTHROPIC_BASE_URL`。支持 OpenAI Chat Completions、Responses 和 Anthropic Messages，也支持 JSON 与 SSE 流式响应。

`UPSTREAM` 填 API 服务地址，去掉末尾的 `/v1`。下面假设你把原来的 `agent.js` 改成了 `revised-agent.js`，且第一次变化发生在第 2 步。

```sh
export UPSTREAM=http://127.0.0.1:8080
node bin/tapefork.js record base.tape.json --upstream "$UPSTREAM" -- node agent.js
node bin/tapefork.js replay base.tape.json -- node agent.js
node bin/tapefork.js fork base.tape.json --from-step 2 --out new.tape.json --upstream "$UPSTREAM" -- node revised-agent.js
node bin/tapefork.js diff base.tape.json new.tape.json --html review.html
```

- **分叉**之前的请求必须一致。如果改的是最开始的系统提示词，请从第 1 步跑起。每次请求都要带上显式的对话历史。
- **接入 CI** 时，用 `replay` 检查请求是否偏离记录，或用 `diff --check` 比较两次录制。发现差异时退出码为 3。加 `--json` 可以让脚本读取结果。
- **分享结果**时，用 **Share card** 或 `diff BASE BRANCH --redact --html share.html`。原始录制文件含有提示词、模型回复和工具结果，请保留在本地。

![分享卡只展示步骤和 token 汇总，不含工具参数](docs/preview-share-card.png)

运行 SDK 和跨语言测试需要 Python 3.10+，确保 `python3` 可用后执行 `npm ci --ignore-scripts && npm test`。

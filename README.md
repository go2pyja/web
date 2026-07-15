# 科灵短剧 Agent — 本地调试 Web

独立前端 + api-proxy，通过本机 AWS 凭证连接 AgentCore Runtime。

**不在** `keling-drama-agent-agentcore` git 仓库内。

## 前提

- Python 3.10+
- AWS CLI 已配置（`aws configure` 或环境变量）
- 已部署 agentcore 项目，并知道 `AGENT_RUNTIME_ARN`、`S3_BUCKET_NAME`

## 配置

编辑 `config.yaml`：

```yaml
aws:
  region: us-east-1
  agent_runtime_arn: "arn:aws:bedrock-agentcore:..."  # 从 agentcore/.env 复制
  s3_bucket: "your-bucket-name"
```

## 启动

Windows（双击或命令行）：

```powershell
.\start.ps1
# 或 start.bat
```

浏览器打开：**http://127.0.0.1:8080**

## 架构

```
浏览器 → api-proxy:8080 (本机)
           ├─ /api/*     → boto3 invoke_agent_runtime + S3
           └─ /          → frontend 静态页面
```

## API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | /api/health | 检查配置与 AWS 凭证 |
| GET | /api/config | 公开配置 |
| POST | /api/tasks | 提交任务（后台 invoke） |
| GET | /api/tasks/{id}/status | 读 S3 status + presign 媒体 |

## 注意

- invoke 在后台线程执行，可能耗时很长；前端每 3 秒轮询 S3 `status.json`
- 图片/视频 URL 会自动转为 S3 presigned 链接
- Runtime 日志在 CloudWatch，本页面展示的是 S3 业务步骤日志

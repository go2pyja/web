"""
Keling Drama Agent — 本地 api-proxy

- 代签 AWS 调用 invoke_agent_runtime
- 读取 S3 tasks/{task_id}/status.json
- 为 s3:// 媒体 URL 生成 presigned 链接
- 同时托管 frontend 静态文件（单端口）
"""

from __future__ import annotations

import json
import logging
import re
import threading
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import boto3
import yaml
from botocore.exceptions import ClientError
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT / "config.yaml"
FRONTEND_DIR = ROOT / "frontend"

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("api-proxy")

PROXY_BUILD = "payload-v1"



# 内存中记录 invoke 线程状态（S3 尚未写入时前端可查询）
_invoke_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()


def load_config() -> dict:
    if not CONFIG_PATH.exists():
        raise FileNotFoundError(f"Config not found: {CONFIG_PATH}")
    with open(CONFIG_PATH, encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def _require_runtime_arn(cfg: dict) -> str:
    arn = (cfg.get("aws") or {}).get("agent_runtime_arn", "").strip()
    if not arn:
        raise HTTPException(
            status_code=503,
            detail="agent_runtime_arn 未配置，请编辑 web/config.yaml",
        )
    return arn


def _require_bucket(cfg: dict) -> str:
    bucket = (cfg.get("aws") or {}).get("s3_bucket", "").strip()
    if not bucket:
        raise HTTPException(
            status_code=503,
            detail="s3_bucket 未配置，请编辑 web/config.yaml",
        )
    return bucket


def _status_key(cfg: dict, task_id: str) -> str:
    prefix = (cfg.get("storage") or {}).get("status_prefix", "tasks/")
    return f"{prefix}{task_id}/status.json"


def _presign_s3_uri(s3_client, uri: str, expires: int) -> str:
    m = S3_URI_RE.match(uri)
    if not m:
        return uri
    bucket, key = m.group(1), m.group(2)
    try:
        return s3_client.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": key},
            ExpiresIn=expires,
        )
    except ClientError as e:
        logger.warning("Presign failed for %s: %s", uri, e)
        return uri


def _presign_deep(obj: Any, s3_client, expires: int) -> Any:
    if isinstance(obj, str):
        if obj.startswith("s3://"):
            return _presign_s3_uri(s3_client, obj, expires)
        return obj
    if isinstance(obj, list):
        return [_presign_deep(item, s3_client, expires) for item in obj]
    if isinstance(obj, dict):
        return {k: _presign_deep(v, s3_client, expires) for k, v in obj.items()}
    return obj


def _runtime_session_id(task_id: str) -> str:
    """AgentCore requires runtimeSessionId length >= 33."""
    session_id = f"{task_id}-{uuid.uuid4().hex}"
    if len(session_id) < 33:
        session_id = uuid.uuid4().hex + uuid.uuid4().hex[:1]
    return session_id


def _run_invoke(task_id: str, payload: dict, cfg: dict) -> None:
    region = cfg["aws"]["region"]
    arn = cfg["aws"]["agent_runtime_arn"]
    session_id = _runtime_session_id(task_id)
    with _jobs_lock:
        _invoke_jobs[task_id]["state"] = "invoking"
        _invoke_jobs[task_id]["runtime_session_id"] = session_id

    try:
        client = boto3.client("bedrock-agentcore", region_name=region)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        logger.info(
            "[invoke] task_id=%s session_id=%s arn=%s payload_len=%d",
            task_id,
            session_id,
            arn,
            len(body),
        )

        resp = client.invoke_agent_runtime(
            agentRuntimeArn=arn,
            runtimeSessionId=session_id,
            payload=body,
            contentType="application/json",
            accept="application/json",
        )

        raw = resp.get("response")
        if hasattr(raw, "read"):
            result_bytes = raw.read()
        else:
            result_bytes = raw or b"{}"

        try:
            result_json = json.loads(result_bytes.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            result_json = {"raw": result_bytes.decode("utf-8", errors="replace")[:2000]}

        with _jobs_lock:
            _invoke_jobs[task_id]["state"] = "invoke_done"
            _invoke_jobs[task_id]["invoke_response"] = result_json
            _invoke_jobs[task_id]["http_status"] = resp.get("statusCode")

        logger.info("[invoke] task_id=%s done status=%s", task_id, resp.get("statusCode"))

    except Exception as e:
        logger.error("[invoke] task_id=%s failed: %s", task_id, e, exc_info=True)
        with _jobs_lock:
            _invoke_jobs[task_id]["state"] = "invoke_failed"
            _invoke_jobs[task_id]["error"] = str(e)


app = FastAPI(title="Keling Drama API Proxy", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class TaskCreateRequest(BaseModel):
    """Runtime 请求体，字段原样转发给 invoke_agent_runtime。"""

    model_config = {"extra": "allow"}

    task_id: str = ""
    premise: str = ""


@app.post("/api/tasks")
def create_task(req: TaskCreateRequest):
    cfg = load_config()
    _require_runtime_arn(cfg)
    _require_bucket(cfg)

    payload = req.model_dump(exclude_none=True)
    if not payload:
        raise HTTPException(status_code=400, detail="请求体不能为空")
    if not str(payload.get("premise", "")).strip() and not str(payload.get("prompt", "")).strip():
        raise HTTPException(status_code=400, detail="请求体需包含 premise 字段")

    task_id = str(payload.get("task_id", "")).strip() or f"short-film-{uuid.uuid4().hex[:8]}"
    payload["task_id"] = task_id

    with _jobs_lock:
        _invoke_jobs[task_id] = {
            "state": "queued",
            "task_id": task_id,
            "created_at": __import__("time").strftime("%Y-%m-%dT%H:%M:%SZ", __import__("time").gmtime()),
        }

    thread = threading.Thread(
        target=_run_invoke,
        args=(task_id, payload, cfg),
        daemon=True,
        name=f"invoke-{task_id}",
    )
    thread.start()

    return {
        "task_id": task_id,
        "status": "started",
        "payload": payload,
        "status_s3": f"s3://{cfg['aws']['s3_bucket']}/{_status_key(cfg, task_id)}",
        "message": "任务已在后台 invoke，请轮询 /api/tasks/{task_id}/status",
    }


@app.get("/api/health")
def health():
    try:
        cfg = load_config()
        arn = (cfg.get("aws") or {}).get("agent_runtime_arn", "")
        bucket = (cfg.get("aws") or {}).get("s3_bucket", "")
        sts = boto3.client("sts", region_name=cfg["aws"]["region"])
        identity = sts.get_caller_identity()
        return {
            "ok": bool(arn and bucket),
            "proxy_build": PROXY_BUILD,
            "region": cfg["aws"]["region"],
            "agent_runtime_arn": arn or "(未配置)",
            "s3_bucket": bucket or "(未配置)",
            "aws_account": identity.get("Account"),
            "aws_arn": identity.get("Arn"),
            "message": "就绪" if (arn and bucket) else "请填写 config.yaml 中的 agent_runtime_arn 和 s3_bucket",
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/config")
def get_public_config():
    cfg = load_config()
    return {
        "region": cfg["aws"]["region"],
        "s3_bucket": cfg["aws"].get("s3_bucket", ""),
        "agent_runtime_arn": cfg["aws"].get("agent_runtime_arn", ""),
        "server_port": cfg["server"]["port"],
        "status_prefix": cfg.get("storage", {}).get("status_prefix", "tasks/"),
    }


@app.get("/api/tasks/{task_id}/status")
def get_task_status(task_id: str, presign: bool = True):
    cfg = load_config()
    bucket = _require_bucket(cfg)
    region = cfg["aws"]["region"]
    expires = int(cfg.get("presign_expires", 3600))

    s3 = boto3.client("s3", region_name=region)
    key = _status_key(cfg, task_id)

    result: dict[str, Any] = {"task_id": task_id, "source": None}

    with _jobs_lock:
        job = _invoke_jobs.get(task_id)
        if job:
            result["invoke_job"] = dict(job)

    try:
        obj = s3.get_object(Bucket=bucket, Key=key)
        status = json.loads(obj["Body"].read().decode("utf-8"))
        result["source"] = "s3"
        result["status"] = status
        if presign:
            result["status"] = _presign_deep(status, s3, expires)
    except ClientError as e:
        if e.response["Error"]["Code"] not in ("NoSuchKey", "404"):
            raise HTTPException(status_code=500, detail=str(e)) from e
        result["source"] = "pending"
        result["status"] = None
        result["message"] = "S3 尚无 status.json，任务可能刚启动或 Runtime 未部署"

    return result


@app.get("/")
def index():
    index_path = FRONTEND_DIR / "index.html"
    if not index_path.exists():
        raise HTTPException(status_code=404, detail="frontend/index.html not found")
    return FileResponse(index_path)


# 静态资源（css/js）
if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


def main():
    cfg = load_config()
    host = cfg["server"]["host"]
    port = int(cfg["server"]["port"])
    import uvicorn

    logger.info("Starting api-proxy + frontend at http://%s:%d", host, port)
    logger.info("Config: %s", CONFIG_PATH)
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()

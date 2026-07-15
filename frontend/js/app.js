/**
 * 科灵短剧 Agent 调试台
 * 支持简洁输入（单章）与原始 JSON 两种提交方式
 */

const API = "";

const SAMPLE_PAYLOAD = {
  task_id: "short-film-test-001",
  premise: "一名女孩在废弃车站听见来自未来的广播。",
  target_chapters: 1,
  target_scenes_per_chapter: 1,
  target_duration_seconds: 30,
  aspect_ratio: "9:16",
  dialogue_mode: "sparse_dialogue",
  output_language: "zh-CN",
};

const SAMPLE_PREMISE = `场景一：深夜，废弃的车站月台只有风声。
女孩独自坐在长椅上，耳机里突然传来杂音。

场景二：广播里传来未来的声音，警告她不要登上即将进站的列车。
她抬头，看见站台尽头出现不属于这个时代的灯光。`;

let pollTimer = null;
let currentTaskId = null;
let activeTab = "simple";

const $ = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    headers: { "Content-Type": "application/json", ...options.headers },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || data.error || res.statusText);
  }
  return data;
}

function genTaskId() {
  const hex = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `short-film-${hex}`;
}

function buildSimplePayload() {
  const premise = $("simple-premise").value.trim();
  if (!premise) {
    throw new Error("请填写剧本 / premise");
  }

  const taskIdInput = $("simple-task-id").value.trim();
  const duration = parseInt($("simple-duration").value, 10);
  const scenes = parseInt($("simple-scenes").value, 10);

  if (!Number.isFinite(duration) || duration < 5) {
    throw new Error("目标时长至少 5 秒");
  }
  if (!Number.isFinite(scenes) || scenes < 1) {
    throw new Error("每章场景数至少为 1");
  }

  return {
    task_id: taskIdInput || genTaskId(),
    premise,
    target_chapters: 1,
    target_scenes_per_chapter: scenes,
    target_duration_seconds: duration,
    aspect_ratio: $("simple-aspect").value,
    dialogue_mode: $("simple-dialogue").value,
    output_language: "zh-CN",
  };
}

function updateSimplePreview() {
  try {
    const payload = buildSimplePayload();
    $("simple-json-preview").textContent = JSON.stringify(payload, null, 2);
  } catch (e) {
    $("simple-json-preview").textContent = `// ${e.message}`;
  }
}

function parseRawPayload() {
  const text = $("input-raw-json").value.trim();
  if (!text) {
    throw new Error("请填写 JSON 请求体");
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (e) {
    throw new Error(`JSON 解析失败: ${e.message}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("JSON 必须是对象");
  }
  if (!payload.premise && !payload.prompt) {
    throw new Error("JSON 需包含 premise 字段");
  }
  if (!payload.task_id) {
    payload.task_id = genTaskId();
  }
  return payload;
}

function getSubmitPayload() {
  return activeTab === "simple" ? buildSimplePayload() : parseRawPayload();
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll(".tab").forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  $("panel-simple").classList.toggle("active", tab === "simple");
  $("panel-simple").hidden = tab !== "simple";
  $("panel-raw").classList.toggle("active", tab === "raw");
  $("panel-raw").hidden = tab !== "raw";
}

function formatRawJson() {
  try {
    const payload = parseRawPayload();
    $("input-raw-json").value = JSON.stringify(payload, null, 2);
    $("submit-msg").textContent = "";
  } catch (e) {
    $("submit-msg").textContent = e.message;
  }
}

function resetRawSample() {
  $("input-raw-json").value = JSON.stringify(SAMPLE_PAYLOAD, null, 2);
  $("submit-msg").textContent = "";
}

async function refreshHealth() {
  const el = $("health-info");
  try {
    const h = await api("/api/health");
    const cls = h.ok ? "health-ok" : "health-warn";
    el.className = `health-info ${cls}`;
    el.innerHTML = `
      <div><strong>Proxy</strong> ${h.proxy_build || "unknown"}</div>
      <div><strong>AWS</strong> ${h.aws_arn || "—"}</div>
      <div><strong>Region</strong> ${h.region}</div>
      <div><strong>Runtime ARN</strong> ${h.agent_runtime_arn}</div>
      <div><strong>S3 Bucket</strong> ${h.s3_bucket}</div>
      <div><strong>状态</strong> ${h.message}</div>
    `;
    $("btn-submit").disabled = !h.ok;
  } catch (e) {
    el.className = "health-info health-err";
    el.textContent = `无法连接 api-proxy: ${e.message}`;
    $("btn-submit").disabled = true;
  }
}

function stopPoll() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  $("btn-stop-poll").disabled = true;
}

function startPoll(taskId) {
  stopPoll();
  currentTaskId = taskId;
  $("task-id-label").textContent = taskId;
  $("btn-stop-poll").disabled = false;

  const tick = async () => {
    try {
      const data = await api(`/api/tasks/${encodeURIComponent(taskId)}/status`);
      renderStatus(data);
      const st = data.status;
      if (st && (st.status === "completed" || st.status === "failed")) {
        stopPoll();
        $("submit-msg").textContent = st.status === "completed" ? "任务已完成" : `任务失败: ${st.error || ""}`;
      }
    } catch (e) {
      console.error(e);
    }
  };

  tick();
  pollTimer = setInterval(tick, 3000);
}

function renderStatus(data) {
  const st = data.status;
  $("raw-json").textContent = JSON.stringify(data, null, 2);

  if (!st) {
    $("progress-meta").innerHTML = "";
    if (data.invoke_job) {
      const job = data.invoke_job;
      const err = job.error ? `<dt>错误</dt><dd class="invoke-error">${esc(job.error)}</dd>` : "";
      $("progress-meta").innerHTML = `
        <dt>Invoke</dt><dd>${esc(job.state)}</dd>
        ${err}
      `;
      if (job.state === "invoke_failed") {
        $("submit-msg").textContent = `Invoke 失败: ${job.error || "未知错误"}`;
        stopPoll();
      }
    }
    return;
  }

  const totalShots = st.total_shots || 0;
  const completedShots = st.completed_shots || 0;
  const pct = totalShots > 0
    ? Math.round((completedShots / totalShots) * 100)
    : (st.status === "completed" ? 100 : 5);
  $("progress-fill").style.width = `${pct}%`;

  $("progress-meta").innerHTML = `
    <dt>状态</dt><dd>${st.status}</dd>
    <dt>当前步骤</dt><dd>${st.current_step || "—"}</dd>
    <dt>章节</dt><dd>${st.completed_chapters || 0} / ${st.total_chapters || 0}</dd>
    <dt>分镜</dt><dd>${completedShots} / ${totalShots}</dd>
    <dt>更新</dt><dd>${st.updated_at || "—"}</dd>
  `;

  renderChapters(st.chapters || []);
  renderShots(st.shots || [], st.result);
  renderSteps(st.steps || []);
}

function renderChapters(chapters) {
  const el = $("chapters-list");
  if (!chapters.length) {
    el.innerHTML = '<span class="list-placeholder">暂无章节</span>';
    return;
  }
  el.innerHTML = chapters.map((c) => `
    <div class="chapter-item">
      <h3>${esc(c.title || `第${c.index}章`)}</h3>
      <p><strong>摘要：</strong>${esc(c.summary || "")}</p>
      <p>${esc((c.content || "").slice(0, 200))}${(c.content || "").length > 200 ? "…" : ""}</p>
    </div>
  `).join("");
}

function renderShots(shots, result) {
  const el = $("shots-gallery");
  let html = "";

  if (result && result.merged_video_url) {
    html += `<div class="shot-card"><h4>最终合并视频</h4>
      <div class="media-row"><video controls src="${escAttr(result.merged_video_url)}"></video></div></div>`;
  }

  if (!shots.length && !html) {
    el.innerHTML = '<span class="gallery-placeholder">暂无分镜资产</span>';
    return;
  }

  html += shots.map((s) => {
    const imgs = [s.first_frame_url, s.last_frame_url].filter(Boolean);
    const imgTags = imgs.map((u) => `<img src="${escAttr(u)}" alt="frame" />`).join("");
    const video = s.video_url
      ? `<video controls src="${escAttr(s.video_url)}"></video>`
      : "";
    return `
      <div class="shot-card">
        <h4>Ch${s.chapter_index} / Shot${s.shot_index}</h4>
        <p style="font-size:0.8rem;color:var(--muted)">${esc(s.image_prompt || "").slice(0, 120)}</p>
        <div class="media-row">${imgTags}${video}</div>
      </div>`;
  }).join("");

  el.innerHTML = html;
}

function renderSteps(steps) {
  const el = $("steps-log");
  if (!steps.length) {
    el.innerHTML = "<li>暂无步骤</li>";
    return;
  }
  el.innerHTML = steps.slice(-50).map((s) =>
    `<li><span class="step-name">${esc(s.step)}</span> — ${esc(s.message || s.timestamp || "")}</li>`
  ).join("");
  el.scrollTop = el.scrollHeight;
}

function esc(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

function escAttr(s) {
  return String(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

async function submitTask() {
  let payload;
  try {
    payload = getSubmitPayload();
  } catch (e) {
    $("submit-msg").textContent = e.message;
    return;
  }

  $("btn-submit").disabled = true;
  $("submit-msg").textContent = "提交中...";

  try {
    const res = await api("/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    $("submit-msg").textContent = `已提交: ${res.task_id}`;
    startPoll(res.task_id);
  } catch (e) {
    $("submit-msg").textContent = `提交失败: ${e.message}`;
  } finally {
    const h = await api("/api/health").catch(() => ({ ok: false }));
    $("btn-submit").disabled = !h.ok;
  }
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

[
  "simple-premise",
  "simple-task-id",
  "simple-duration",
  "simple-aspect",
  "simple-scenes",
  "simple-dialogue",
].forEach((id) => {
  const el = $(id);
  el.addEventListener("input", updateSimplePreview);
  el.addEventListener("change", updateSimplePreview);
});

$("btn-refresh-health").addEventListener("click", refreshHealth);
$("btn-submit").addEventListener("click", submitTask);
$("btn-stop-poll").addEventListener("click", stopPoll);
$("btn-format-json").addEventListener("click", formatRawJson);
$("btn-reset-sample").addEventListener("click", resetRawSample);

$("simple-premise").placeholder = SAMPLE_PREMISE.slice(0, 60) + "...";
resetRawSample();
updateSimplePreview();
refreshHealth();

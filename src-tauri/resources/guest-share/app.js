(function () {
  "use strict";

  function readToken() {
    var hash = (window.location.hash || "").replace(/^#/, "").trim();
    if (hash) return hash;
    var m = /^\/guest\/([a-zA-Z0-9_-]{16,128})/.exec(window.location.pathname || "");
    return m ? m[1] : "";
  }

  var token = readToken();
  var allFiles = [];
  var activeFile = "";

  var els = {
    title: document.getElementById("project-title"),
    meta: document.getElementById("share-meta"),
    main: document.getElementById("app-main"),
    errCard: document.getElementById("error-card"),
    errText: document.getElementById("error-text"),
    goal: document.getElementById("project-goal"),
    steps: document.getElementById("steps-list"),
    files: document.getElementById("files-list"),
    filter: document.getElementById("file-filter"),
    previewTitle: document.getElementById("preview-title"),
    previewNote: document.getElementById("preview-note"),
    previewBody: document.getElementById("preview-body"),
    qaCard: document.getElementById("qa-card"),
    qaList: document.getElementById("qa-list"),
    commentsHint: document.getElementById("comments-hint"),
    commentsList: document.getElementById("comments-list"),
    form: document.getElementById("comment-form"),
    author: document.getElementById("author-input"),
    ref: document.getElementById("ref-input"),
    body: document.getElementById("body-input"),
    formStatus: document.getElementById("form-status"),
    submitBtn: document.getElementById("submit-btn"),
    refreshBtn: document.getElementById("refresh-btn"),
  };

  function showError(msg) {
    els.main.hidden = true;
    els.errCard.hidden = false;
    els.errText.textContent = msg;
    els.title.textContent = "只读围观链接不可用";
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  async function apiGet(url) {
    var res = await fetch(url, {
      method: "GET",
      headers: { "X-Mesa-Guest-Token": token },
      cache: "no-store",
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ("请求失败（HTTP " + res.status + "）"));
    return data;
  }

  async function apiPost(url, payload) {
    var res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Mesa-Guest-Token": token,
      },
      body: JSON.stringify(payload),
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ("提交失败（HTTP " + res.status + "）"));
    return data;
  }

  function renderSteps(steps) {
    clearNode(els.steps);
    if (!Array.isArray(steps) || steps.length === 0) {
      var p = document.createElement("p");
      p.className = "meta";
      p.textContent = "当前项目为自由对话项目，无固定流程步骤。";
      els.steps.appendChild(p);
      return;
    }
    steps.forEach(function (st, idx) {
      var box = document.createElement("div");
      box.className = "step-item";
      var top = document.createElement("div");
      top.className = "step-top";
      var name = document.createElement("span");
      name.textContent = (idx + 1) + ". " + (st.title || st.id || "步骤");
      var state = document.createElement("span");
      state.className = "step-state " + (st.statusTone || "");
      state.textContent = st.statusLabel || "";
      top.appendChild(name);
      top.appendChild(state);
      box.appendChild(top);
      if (st.summary) {
        var desc = document.createElement("p");
        desc.className = "step-desc";
        desc.textContent = st.summary;
        box.appendChild(desc);
      }
      els.steps.appendChild(box);
    });
  }

  function renderFiles() {
    var q = (els.filter.value || "").trim().toLowerCase();
    var shown = q
      ? allFiles.filter(function (f) { return f.toLowerCase().indexOf(q) >= 0; })
      : allFiles;
    clearNode(els.files);
    if (shown.length === 0) {
      var li = document.createElement("li");
      li.className = "meta";
      li.textContent = q ? "没有匹配的文件" : "暂无可预览文件";
      els.files.appendChild(li);
      return;
    }
    shown.forEach(function (rel) {
      var li = document.createElement("li");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "file-btn" + (rel === activeFile ? " active" : "");
      btn.textContent = rel;
      btn.title = rel;
      btn.addEventListener("click", function () {
        void loadFile(rel);
      });
      li.appendChild(btn);
      els.files.appendChild(li);
    });
  }

  async function loadFile(rel) {
    activeFile = rel;
    renderFiles();
    els.previewTitle.textContent = rel;
    els.previewNote.textContent = "加载中…";
    els.previewBody.textContent = "";
    try {
      var res = await apiGet("/api/guest/file?path=" + encodeURIComponent(rel));
      els.previewBody.textContent = res.text || "";
      els.previewNote.textContent = res.truncated ? "仅展示前 256KB · 已脱敏" : "只读 · 已脱敏";
      if (!els.ref.value) els.ref.value = rel;
    } catch (err) {
      els.previewBody.textContent = String(err.message || err);
      els.previewNote.textContent = "无法预览";
    }
  }

  function renderQa(turns) {
    clearNode(els.qaList);
    if (!Array.isArray(turns) || turns.length === 0) {
      els.qaCard.hidden = true;
      return;
    }
    els.qaCard.hidden = false;
    turns.forEach(function (t) {
      var box = document.createElement("div");
      box.className = "qa-item";
      var q = document.createElement("div");
      q.className = "qa-q";
      q.textContent = "问：" + (t.question || "");
      var a = document.createElement("div");
      a.className = "qa-a";
      a.textContent = t.answer || "";
      box.appendChild(q);
      box.appendChild(a);
      els.qaList.appendChild(box);
    });
  }

  function renderComments(comments, allowComments) {
    clearNode(els.commentsList);
    els.form.hidden = !allowComments;
    els.commentsHint.textContent = allowComments
      ? "批注仅进入作者待审队列，不会自动改文件或触发 AI"
      : "作者已关闭本链接的批注功能";
    if (!Array.isArray(comments) || comments.length === 0) {
      var p = document.createElement("p");
      p.className = "meta";
      p.textContent = allowComments ? "暂无批注，欢迎在下方写下修改意见。" : "暂无批注。";
      els.commentsList.appendChild(p);
      return;
    }
    comments.forEach(function (c) {
      var box = document.createElement("div");
      box.className = "comment-item";
      var head = document.createElement("div");
      head.className = "comment-head";
      var author = document.createElement("span");
      author.className = "comment-author";
      author.textContent = c.author || "访客";
      head.appendChild(author);
      if (c.refTitle) {
        var rf = document.createElement("span");
        rf.className = "comment-ref";
        rf.textContent = "@" + c.refTitle;
        head.appendChild(rf);
      }
      var time = document.createElement("span");
      time.className = "meta";
      time.textContent = c.createdAt ? c.createdAt.replace("T", " ").slice(0, 16) : "";
      head.appendChild(time);
      var body = document.createElement("div");
      body.className = "comment-body";
      body.textContent = c.body || "";
      box.appendChild(head);
      box.appendChild(body);
      els.commentsList.appendChild(box);
    });
  }

  async function refresh() {
    if (!token) {
      showError("链接缺少访问凭证，请请项目作者重新复制完整只读围观链接。");
      return;
    }
    try {
      var data = await apiGet("/api/guest/overview");
      els.errCard.hidden = true;
      els.main.hidden = false;
      els.title.textContent = data.projectName || "项目进度";
      els.meta.textContent =
        (data.label ? data.label + " · " : "") +
        "有效期至 " + (data.expiresAt ? data.expiresAt.replace("T", " ").slice(0, 16) : "") +
        " · 只读围观（已脱敏）";
      els.goal.textContent = data.summary || "只读展示当前项目进展与关键文件。";
      renderSteps(data.steps || []);
      allFiles = Array.isArray(data.files) ? data.files : [];
      renderFiles();
      renderQa(data.recentQa || []);
      renderComments(data.comments || [], Boolean(data.allowComments));
    } catch (err) {
      showError(String(err.message || err));
    }
  }

  els.filter.addEventListener("input", renderFiles);
  els.refreshBtn.addEventListener("click", function () { void refresh(); });

  els.form.addEventListener("submit", async function (e) {
    e.preventDefault();
    var body = (els.body.value || "").trim();
    if (!body) {
      els.formStatus.textContent = "请先写下批注内容";
      return;
    }
    els.submitBtn.disabled = true;
    els.formStatus.textContent = "正在提交…";
    try {
      await apiPost("/api/guest/comment", {
        author: (els.author.value || "").trim(),
        refTitle: (els.ref.value || "").trim(),
        body: body,
      });
      els.body.value = "";
      els.formStatus.textContent = "已送入作者待审队列";
      await refresh();
    } catch (err) {
      els.formStatus.textContent = String(err.message || err);
    } finally {
      els.submitBtn.disabled = false;
    }
  });

  void refresh();
})();

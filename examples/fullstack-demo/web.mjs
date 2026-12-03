import http from "node:http";
import path from "node:path";

const host = process.env.WEB_HOST || "127.0.0.1";
const port = Number.parseInt(process.env.WEB_PORT || process.env.PORT || "3000", 10);
const apiUrl = process.env.API_URL || "http://127.0.0.1:3001";
const worktree = process.env.WORKTREE_SLUG || path.basename(process.cwd());

function escapeHtml(raw) {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtml() {
  const safeWorktree = escapeHtml(worktree);
  const safeApiUrl = escapeHtml(apiUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>wtlane fullstack demo — ${safeWorktree}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 680px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    code { background: #f2f4f7; padding: 0.15rem 0.35rem; border-radius: 4px; }
    pre { background: #111827; color: #f9fafb; padding: 1rem; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>wtlane Fullstack Demo</h1>
  <p><strong>Worktree:</strong> <code>${safeWorktree}</code></p>
  <p><strong>Web Port:</strong> <code>${port}</code></p>
  <p><strong>API URL:</strong> <code>${safeApiUrl}</code></p>
</body>
</html>
`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);

  if (url.pathname === "/health") {
    const body = JSON.stringify({
      ok: true,
      service: "web",
      worktree,
      port,
      apiUrl,
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
    return;
  }

  if (url.pathname === "/") {
    const accept = String(req.headers.accept || "");
    if (accept.includes("application/json")) {
      const body = JSON.stringify({
        ok: true,
        service: "web",
        worktree,
        port,
        apiUrl,
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(body);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderHtml());
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: "not_found", path: url.pathname }));
});

server.listen(port, host, () => {
  process.stderr.write(
    `[web] worktree=${worktree} listening on http://${host}:${port} (API_URL=${apiUrl})\n`,
  );
});

const shutdown = () => {
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

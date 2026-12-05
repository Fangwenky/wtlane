import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { generateCspNonce, generateCsrfToken, renderControlTowerPage } from "../../src/ui/index.js";

describe("Control Tower SPA page renderer", () => {
  const sampleCsrf = "a".repeat(64);
  const sampleNonce = "dGVzdG5vbmNlMTIzNDU2Nw==";

  it("renders a self-contained HTML page strictly under 35 KB UTF-8 (within 34 KB target)", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);
    const bytes = Buffer.byteLength(html, "utf8");

    expect(bytes).toBeGreaterThan(2_048);
    expect(bytes).toBeLessThan(35 * 1024);
    expect(bytes).toBeLessThanOrEqual(34 * 1024);
  });

  it("contains zero external CDN or font URLs (only standard SVG xmlns)", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);
    const urls = Array.from(html.matchAll(/https?:\/\/[^\s"'<>]+/gi), (m) => m[0]);

    expect(urls.length).toBeGreaterThanOrEqual(1);
    for (const url of urls) {
      expect(url).toBe("http://www.w3.org/2000/svg");
    }

    // Ensure every occurrence is strictly an SVG xmlns attribute.
    const xmlnsMatches = html.match(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g) ?? [];
    expect(xmlnsMatches.length).toBe(urls.length);
  });

  it("enforces zero XSS surface: no inline on*= handlers, no innerHTML, strict nonce on all scripts", () => {
    const csrf = generateCsrfToken();
    const nonce = generateCspNonce();
    const html = renderControlTowerPage(csrf, nonce);

    // Zero inline event handler attributes anywhere in HTML or JS.
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    // Zero innerHTML anywhere in HTML or JS.
    expect(html).not.toMatch(/innerHTML/i);

    // Embedded CSRF meta tag.
    expect(html).toContain(`<meta name="wtlane-csrf" content="${csrf}">`);

    // Every <script> tag must carry the exact per-request nonce.
    const scriptTags = Array.from(html.matchAll(/<script\b([^>]*)>/gi));
    expect(scriptTags.length).toBeGreaterThanOrEqual(1);
    for (const match of scriptTags) {
      const attrs = (match[1] ?? "").trim();
      expect(attrs).toBe(`nonce="${nonce}"`);
    }
  });

  it("embeds the inline dual-node wtlane SVG logo and Swiss Control Tower UI sections", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);

    // Inline logo matching assets/logo.svg geometry + signal orange nodes.
    expect(html).toContain('viewBox="0 0 128 84"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('fill="#F97316"');
    expect(html).toContain('cx="21.5" cy="66"');
    expect(html).toContain('cx="106.5" cy="18"');

    // Key UI landmarks, endpoints, and safe link/CSRF wiring.
    expect(html).toContain("Control Tower");
    expect(html).toContain("Active Lanes");
    expect(html).toContain("Managed Processes");
    expect(html).toContain("Requests · 60s");
    expect(html).toContain("Live Traffic");
    expect(html).toContain("GC Cleanup");
    expect(html).toContain("/api/events");
    expect(html).toContain("/api/snapshot");
    expect(html).toContain("/api/gc/preview");
    expect(html).toContain("/api/gc");
    expect(html).toContain("/logs/stream");
    expect(html).toContain("/env-snippet");
    expect(html).toContain("/reset");
    expect(html).toContain("/down");
    expect(html).toContain("/doctor");
    expect(html).toContain("X-Wtlane-Token");
    expect(html).toContain("noopener noreferrer");
    expect(html).toContain("tabular-nums");
    // Zero arbitrary command execution / Start / Restart endpoints
    expect(html).not.toMatch(/\/(start|restart|exec)\b/);
  });

  it("enforces v0.4.0 light-dark() theme tokens, WCAG AA ANSI palette, and visual guardrails", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);

    // Native light-dark() deduplicated theme system
    expect(html).toContain("color-scheme:light dark");
    expect(html).toContain(':root[data-theme="light"]{color-scheme:light}');
    expect(html).toContain(':root[data-theme="dark"]{color-scheme:dark}');
    expect(html).toContain("light-dark(");

    // WCAG AA >= 4.5:1 light/dark ANSI & tertiary text colors
    expect(html).toContain("#A16207");
    expect(html).toContain("#0E7490");
    expect(html).toContain("#8B8B94");

    // Typography & reduced-motion constraints (weights strictly 400/500/600)
    expect(html).not.toMatch(/font-weight\s*:\s*700/);
    expect(html).toContain("prefers-reduced-motion:reduce");

    // 680px shared drawer, KV cards, Primary Reset DB aria-disabled lock, and Cancel-focused dual modals
    expect(html).toContain("min(680px,100vw)");
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="log"');
    expect(html).toContain('"aria-disabled":"true"');
    expect(html).toContain("Primary-DB Fuse");
    expect(html).toContain("SIGTERM ▸ 5s ▸ ");
    expect(html).toContain("SIGKILL");
    expect(html).toContain("alertdialog");
    expect(html).toContain('$("mc").focus?.()');
  });

  it("produces 100% syntactically valid JavaScript in every inline <script> block", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);
    const scriptBlocks = Array.from(
      html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
      (m) => m[1] ?? "",
    );

    expect(scriptBlocks.length).toBeGreaterThanOrEqual(1);
    for (const [idx, code] of scriptBlocks.entries()) {
      expect(code.trim().length).toBeGreaterThan(100);
      expect(
        () => new vm.Script(code, { filename: `control-tower-inline-${idx}.js` }),
      ).not.toThrow();
    }
  });

  it("enforces [hidden] display:none!important so inline-flex badges like 0-orphan GC badge stay hidden", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);
    expect(html).toContain("[hidden]{display:none!important}");
    expect(html).toContain('<span id="gcb" class="cb m" hidden>0</span>');
  });

  it("embeds an inline data:image/svg+xml dual-node favicon in <head> to prevent /favicon.ico 404", () => {
    const html = renderControlTowerPage(sampleCsrf, sampleNonce);
    const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
    expect(headMatch).not.toBeNull();
    const head = headMatch?.[1] ?? "";

    const iconMatch = head.match(
      /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="(data:image\/svg\+xml,[^"]+)">/i,
    );
    expect(iconMatch).not.toBeNull();

    const decodedSvg = decodeURIComponent(
      (iconMatch?.[1] ?? "").replace("data:image/svg+xml,", ""),
    );
    expect(decodedSvg).toContain("<svg ");
    expect(decodedSvg).toContain("fill='#F97316'");
    expect((decodedSvg.match(/<circle\b/g) ?? []).length).toBe(2);
  });

  it("HTML-escapes attribute values for csrfToken and nonce defense-in-depth", () => {
    const html = renderControlTowerPage('tok"en<script>', "non\"ce'&<>");
    expect(html).toContain('content="tok&quot;en&lt;script&gt;"');
    expect(html).toContain('nonce="non&quot;ce&#39;&amp;&lt;&gt;"');
  });
});

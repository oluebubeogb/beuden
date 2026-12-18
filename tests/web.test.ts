import { describe, it, expect, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startServer } from "../apps/web/server";
import { makeTempDir, rmDir, sleep } from "./helpers";

const homes: string[] = [];

function tempHome(): string {
  const dir = makeTempDir("beuden-web-");
  homes.push(dir);
  return dir;
}

afterEach(() => {
  while (homes.length) rmDir(homes.pop() as string);
});

function post(url: string, body: unknown) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Beuden web UI server", () => {
  it("serves the UI and supports projects, ignore rules, settings, zip, upload, and chat error reporting", async () => {
    const home = tempHome();
    const { server, url } = startServer({ port: 0, home });
    try {
      // Static UI
      const htmlRes = await fetch(url + "/");
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("Beuden");
      expect(html).toContain("bdn v0.0.1");
      expect(html).toContain("Chat &amp; live instructions");
      expect(html).toContain("Download zip");
      expect((await fetch(url + "/styles.css")).status).toBe(200);
      expect((await fetch(url + "/app.js")).status).toBe(200);

      // Empty state
      let state: any = await (await fetch(url + "/api/state")).json();
      expect(state.projects).toEqual([]);
      expect(state.project).toBeNull();

      // Create a project
      const createdRes = await post(url + "/api/projects/new", { name: "Web Demo" });
      expect(createdRes.status).toBe(200);
      const created: any = await createdRes.json();
      const id = created.project.id;
      expect(fs.existsSync(created.project.path)).toBe(true);
      fs.writeFileSync(path.join(created.project.path, "index.html"), "<h1>hi</h1>\n");

      // Ignore + settings APIs
      const addRule = await post(url + "/api/ignore", { projectId: id, action: "add", path: "secrets/" });
      expect(addRule.status).toBe(200);
      await post(url + "/api/settings", { key: "auto_commit", value: "off" });
      const badSetting = await post(url + "/api/settings", { key: "mode", value: "turbo" });
      expect(badSetting.status).toBe(400);

      state = await (await fetch(url + "/api/state?project=" + encodeURIComponent(id))).json();
      expect(state.project.id).toBe(id);
      expect(state.tree.some((n: any) => n.path === "index.html")).toBe(true);
      expect(state.tree.some((n: any) => n.path === "node_modules")).toBe(false);
      expect(state.ignore.protectedRules.some((r: any) => r.path === "secrets")).toBe(true);
      expect(state.ignore.hardRules.some((r: string) => r.includes("node_modules"))).toBe(true);
      expect(state.settings.auto_commit).toBe("off");
      expect(state.tokenConfigured).toBe(false);
      expect(Array.isArray(state.activity)).toBe(true);

      // Download clean zip
      const zipRes = await fetch(url + "/api/zip?project=" + encodeURIComponent(id));
      expect(zipRes.status).toBe(200);
      expect(zipRes.headers.get("content-type")).toContain("zip");
      const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
      expect(zipBytes[0]).toBe(0x50);
      expect(zipBytes[1]).toBe(0x4b);

      // Upload the zip as a new project
      const form = new FormData();
      form.append("file", new File([zipBytes], "uploaded-demo.zip", { type: "application/zip" }));
      const uploadRes = await fetch(url + "/api/projects/upload", { method: "POST", body: form });
      expect(uploadRes.status).toBe(200);
      const uploaded: any = await uploadRes.json();
      expect(uploaded.project.name).toBe("uploaded-demo");
      expect(uploaded.extracted).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(uploaded.project.path, "index.html"))).toBe(true);
      expect(path.resolve(uploaded.project.path).startsWith(path.resolve(home, "workspace"))).toBe(true);

      // Chat with no token starts a background build that logs a clear error (no crash)
      const chatRes = await post(url + "/api/chat", { projectId: id, message: "build a calculator" });
      expect(chatRes.status).toBe(200);
      const chat: any = await chatRes.json();
      expect(chat.mode).toBe("build");
      expect(chat.started).toBe(true);
      await sleep(250);
      state = await (await fetch(url + "/api/state?project=" + encodeURIComponent(id))).json();
      expect(state.activity.some((a: any) => a.type === "error" && /Replicate API token is missing/.test(a.message))).toBe(true);

      // Unknown route
      const missing = await fetch(url + "/api/nope");
      expect(missing.status).toBe(404);
    } finally {
      server.stop(true);
    }
  }, 30_000);
});

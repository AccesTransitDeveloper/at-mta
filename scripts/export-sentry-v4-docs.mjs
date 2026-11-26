// Offline report and callback contract. No production URL or secret embedded.
// Usage: node scripts/export-sentry-v4-docs.mjs <installed yaml/dist/index.js>
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const module = await import(pathToFileURL(resolve(process.argv[2])).href);
const yaml = module.default ?? module;
const source = yaml.parse(await readFile("lib/api-spec/openapi.yaml", "utf8"));
const paths = Object.fromEntries(Object.entries(source.paths).filter(([path]) => path.startsWith("/sentry/v4/")));
const schemas = Object.fromEntries(Object.entries(source.components.schemas).filter(([name]) => name.startsWith("SentryV4")));
const spec = {
  openapi: "3.1.0",
  info: {
    title: "Accessible Transit — Sentry v4 sandbox callbacks",
    version: "1.0.0",
    description: "Isolated, opt-in sandbox implementation derived from official Sentry API 4.10. Locally and manually over development HTTPS verified; Sentry-originated tests remain pending. Sentry REST authentication currently returns 401. Trips are stored as Processed, not accepted for dispatch. Read the integration report before configuring URLs.",
  },
  servers: [{ url: process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}/api` : "/api",
    description: "Development callback host only; not registered or verified by Sentry and not a production URL" }],
  paths,
  components: { schemas, securitySchemes: { SentryV4CallbackKey: source.components.securitySchemes.SentryV4CallbackKey } },
};
const refs = [...JSON.stringify(spec).matchAll(/"#\/components\/schemas\/([^"]+)"/g)].map((match) => match[1]);
for (const ref of refs) if (!schemas[ref]) throw new Error(`Unresolved schema: ${ref}`);
const json = JSON.stringify(spec, null, 2);
await writeFile("docs/sentry-v4-callbacks.openapi.json", json + "\n");
await writeFile("docs/sentry-v4-callbacks.openapi.yaml", yaml.stringify(spec));

const markdown = await readFile("docs/sentry-v4-integration.md", "utf8");
const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const download = (file, mime, content, label) => `<a download="${file}" href="data:${mime};base64,${Buffer.from(content).toString("base64")}">${label}</a>`;
await writeFile("docs/sentry-v4-integration.html", `<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sentry API 4.0 — шесть подключений</title>
<style>
body{margin:0;background:#f5f7fa;color:#1f2937;font:16px/1.6 system-ui,sans-serif}
main{max-width:1050px;margin:36px auto;padding:32px;background:#fff;border:1px solid #dce3ea;border-radius:10px}
h1{font-size:28px;line-height:1.3}a{color:#1559ad}nav{display:flex;gap:16px;flex-wrap:wrap;padding:16px 0}
.notice{padding:16px;border-left:4px solid #b7791f;background:#fff8e8}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.6 ui-monospace,monospace;border-top:1px solid #e5e7eb;padding-top:24px}
@media(max-width:650px){main{margin:0;padding:20px;border:0}h1{font-size:24px}}
</style><main>
<h1>Sentry API 4.0: шесть подключений</h1>
<p class="notice"><strong>Обработчики проверены вручную через HTTPS. Обмен с Sentry ещё не подтверждён.</strong><br>
Тестовый режим включён только в development. Sentry API возвращает 401.
Production-профиль не менялся. Секретов в этом файле нет.</p>
<nav>${download("sentry-v4-callbacks.openapi.json", "application/json", json, "Скачать OpenAPI JSON")}
${download("sentry-v4-callbacks.openapi.yaml", "text/yaml", yaml.stringify(spec), "Скачать OpenAPI YAML")}
<a href="https://dsp-integration.test.sentryms.com/documentation/api-v4">Официальная документация Sentry</a></nav>
<pre>${escape(markdown)}</pre></main></html>`);
console.log("Exported offline Sentry v4 report and six-route OpenAPI contract, without secrets.");

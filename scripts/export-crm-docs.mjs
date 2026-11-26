// Export only the CRM-relevant part of the existing contract and an offline guide.
// Usage: node scripts/export-crm-docs.mjs <installed yaml/dist/index.js>
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const yamlModule = await import(pathToFileURL(resolve(process.argv[2])).href);
const yaml = yamlModule.default ?? yamlModule;
const source = yaml.parse(await readFile("lib/api-spec/openapi.yaml", "utf8"));
const selectedPaths = [
  "/healthz", "/mta/trips", "/mta/trips/{id}", "/mta/trips/{id}/status",
  "/mta/trips/{id}/payment-breakdown", "/mta/trips/{id}/payment", "/mta/trips/{id}/assign",
  "/mta/drivers", "/mta/drivers/{id}", "/mta/drivers/{id}/location", "/mta/drivers/nearby",
];
const spec = {
  openapi: "3.1.0",
  info: {
    title: "MTA CRM API — current implementation",
    version: "1.0.0",
    description: "Contract exported from current workspace handlers. Not a new scoped CRM API. Unpublished workspace changes may be absent in production. Read crm-integration.html for limitations, permissions, polling and test-access rules.",
  },
  servers: [{ url: "https://mta-accessibletransit.com/api", description: "Production; authenticated operations not exercised during documentation export" }],
  security: [{ adminSession: [] }],
  paths: Object.fromEntries(selectedPaths.map((key) => [key, structuredClone(source.paths[key])])),
  components: { securitySchemes: { adminSession: { type: "apiKey", in: "cookie", name: "connect.sid", description: "Obtained via POST /auth/login. A signed session cookie, not a CRM API key. Keep in protected server-side cookie jar. Session may disappear on server restart." } }, schemas: {} },
};
const jsonBody = (schema) => ({ required: true, content: { "application/json": { schema } } });
const response = (description, schema = { type: "object", additionalProperties: true }) => ({
  description, content: { "application/json": { schema } },
});
const idParameter = [{ in: "path", name: "id", required: true, schema: { type: "integer" } }];
spec.paths["/auth/login"] = { post: {
  operationId: "crmSessionLogin", security: [],
  summary: "Open a password-authenticated admin-panel session",
  requestBody: jsonBody({ type: "object", properties: { password: { type: "string", format: "password", writeOnly: true } }, required: ["password"] }),
  responses: { "200": { ...response("Session opened; save Set-Cookie"), headers: { "Set-Cookie": { schema: { type: "string" }, description: "Contains connect.sid; confidential" } } }, "400": response("Password required"), "401": response("Invalid password"), "500": response("Auth configuration/session error") },
} };
spec.paths["/auth/me"] = { get: { operationId: "crmSessionMe", summary: "Check the current session and role", responses: { "200": response("Authenticated identity"), "401": response("Not authenticated") } } };
spec.paths["/auth/logout"] = { post: { operationId: "crmSessionLogout", summary: "Destroy session", responses: { "200": response("Session destroyed") } } };
spec.paths["/healthz"].get.security = [];
spec.paths["/mta/trips/{id}/rematch"] = { post: {
  operationId: "crmRematchTrip", parameters: idParameter,
  summary: "Requeue a pending_match/offered trip and clear its current offer",
  responses: { "200": response("Trip requeued; matching is asynchronous"), "400": response("Invalid ID or status"), "404": response("Trip not found"), "409": response("Concurrent state change") },
} };
spec.paths["/mta/trips"].get.parameters.find((p) => p.name === "limit").schema = { type: "integer", minimum: 0, default: 200 };
spec.paths["/mta/trips"].get.parameters.find((p) => p.name === "offset").schema = { type: "integer", minimum: 0, default: 0 };
spec.paths["/mta/trips"].get.parameters.push({
  in: "query", name: "upcoming", schema: { type: "string", enum: ["true", "false"], default: "true" },
  description: "Only affects status=pending_match. false includes old trips; otherwise scheduledTime >= NOW minus 2 hours.",
});
spec.paths["/mta/trips"].get.description = "Returns a plain array ordered by scheduledTime ascending. No total/cursor/updated_since/date/driver filter. Deduplicate offset pages by internal trip id.";
spec.paths["/mta/trips/{id}/assign"].post.description = "Only pending_match/offered. driver_id is internal driver.id, while returned assignedDriverId is driver.externalDriverId. Success books locally; broker confirmation runs separately. No replacement after booked and no Idempotency-Key.";
spec.paths["/mta/trips/{id}/status"].patch.description = "booked requires an unexpired offered trip reserved for driver_id. Other statuses do not have a full enforced transition matrix. Cancellation is local and broker-callback delivery is not guaranteed. No Idempotency-Key.";
const used = new Set();
function collectRefs(value) {
  if (!value || typeof value !== "object") return;
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/components/schemas/")) {
    const name = value.$ref.split("/").at(-1);
    if (!used.has(name)) {
      used.add(name);
      if (!source.components.schemas[name]) throw new Error(`Missing schema ${name}`);
      spec.components.schemas[name] = structuredClone(source.components.schemas[name]);
      collectRefs(spec.components.schemas[name]);
    }
  }
  for (const item of Object.values(value)) collectRefs(item);
}
collectRefs(spec.paths);
const trip = spec.components.schemas.MtaTrip;
trip.properties.assignedDriverId.description = "External driver ID; join to MtaDriver.externalDriverId. Assign requires internal numeric driver.id.";
trip.properties.id.description = "Persistent internal ID in this database; environments have different IDs.";
for (const key of ["partnerConfirmationStatus", "partnerConfirmationError", "partnerConfirmationAttemptedAt"]) {
  trip.properties[key] = { type: ["string", "null"], description: "Workspace implementation field; confirm availability on deployed build. Local booked does not imply confirmed by broker." };
}
trip.properties.partnerConfirmationStatus.enum = ["pending", "confirmed", "failed", "outcome_unknown", "not_applicable", null];
spec.components.schemas.TripStatusUpdate.properties.total_fare_cents.description = "Optional commission calculation amount on completion; omission can use the saved fare.";
spec.components.schemas.MtaDriver.properties.id.description = "Internal numeric driver ID, used in assign driver_id and driver-detail URLs.";
spec.components.schemas.MtaDriver.properties.externalDriverId.description = "External Core driver ID; matches trip.assignedDriverId.";
spec.components.schemas.MtaDriver.properties.pushEndpoint.description = "Internal field; may contain sensitive push information. Do not consume, forward or log it in CRM.";
for (const [path, operations] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(operations)) {
    if (!["get", "post", "patch"].includes(method)) continue;
    if (!path.startsWith("/auth") && path !== "/healthz") {
      op.responses["401"] = response("Admin session missing or expired", { $ref: "#/components/schemas/ErrorResponse" });
      if (["post", "patch"].includes(method)) {
        op.responses["400"] ??= response("Invalid request", { $ref: "#/components/schemas/ErrorResponse" });
        if (path.includes("/trips/")) op.responses["409"] ??= response("State conflict or forbidden operation for this trip state", { $ref: "#/components/schemas/ErrorResponse" });
      }
    }
  }
}
spec.paths["/mta/trips/{id}/payment"].patch.responses["403"] = response("Only administrator/financial_manager may edit payments");
const markdown = await readFile("docs/crm-integration.md", "utf8");
const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const inline = (value) => escape(value).replace(/`([^`]+)`/g, "<code>$1</code>");
let fenced = false, table = false, paragraph = [];
const sections = [];
function flush() { if (paragraph.length) { sections.push(`<p>${inline(paragraph.join(" "))}</p>`); paragraph = []; } }
for (const line of markdown.split("\n")) {
  if (line.startsWith("```")) { flush(); fenced = !fenced; sections.push(fenced ? "<pre><code>" : "</code></pre>"); continue; }
  if (fenced) { sections.push(escape(line) + "\n"); continue; }
  if (line.startsWith("|")) {
    flush();
    if (/^\|[\s|:-]+\|$/.test(line)) continue;
    if (!table) { sections.push('<div class="table-wrap"><table>'); table = true; }
    sections.push("<tr>" + line.split("|").slice(1, -1).map((cell) => `<td>${inline(cell.trim())}</td>`).join("") + "</tr>");
    continue;
  }
  if (table) { sections.push("</table></div>"); table = false; }
  if (!line.trim()) { flush(); continue; }
  const heading = line.match(/^(#{1,3}) (.*)$/);
  if (heading) { flush(); const n = heading[1].length; sections.push(`<h${n}>${inline(heading[2])}</h${n}>`); continue; }
  if (line.startsWith("- ")) { flush(); sections.push(`<p class="bullet">• ${inline(line.slice(2))}</p>`); continue; }
  paragraph.push(line);
}
flush();
if (table) sections.push("</table></div>");
const openapi = JSON.stringify(spec, null, 2);
const downloadHref = "data:application/json;base64," + Buffer.from(openapi).toString("base64");
const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MTA CRM API — документация</title><style>body{margin:0;background:#f5f7fa;color:#172334;font:15px/1.65 system-ui,sans-serif}main{max-width:1050px;margin:auto;padding:36px 24px}h1,h2,h3{line-height:1.25}h1{font-size:30px}h2{margin-top:38px;padding-top:20px;border-top:1px solid #d8e0eb}h3{margin-top:28px}p{margin:12px 0}code{font:13px ui-monospace,monospace;overflow-wrap:anywhere;background:#e9eef5;padding:2px 4px;border-radius:3px}pre{white-space:pre-wrap;overflow:auto;padding:18px;background:#e9eef5;border-radius:8px}pre code{padding:0}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;background:#fff;font-size:13px}td{border:1px solid #d8e0eb;padding:9px;vertical-align:top}tr:first-child{font-weight:700;background:#e9eef5}.bullet{margin:6px 0}.downloads{padding:18px;background:#fff;border:1px solid #d8e0eb;border-radius:8px}.download{display:inline-block;background:#195ad0;color:#fff;padding:10px 18px;border-radius:5px;text-decoration:none}small{display:block;margin-top:8px;color:#52637a}@media print{body{background:white}main{padding:0}.downloads{display:none}h2{break-after:avoid}pre,table{break-inside:avoid}}</style><main><div class="downloads"><a class="download" download="mta-crm.openapi.json" href="${downloadHref}">Скачать OpenAPI JSON для Swagger / Postman</a><small>Документация текущей реализации. Ключи и пароли не включены. Отдельный CRM API и тестовый доступ этим документом не создаются.</small></div>${sections.join("\n")}</main></html>`;
await mkdir("docs", { recursive: true });
await writeFile("docs/mta-crm.openapi.json", openapi + "\n");
await writeFile("docs/crm-integration.html", html);
await writeFile("docs/mta-crm.openapi.yaml", yaml.stringify(spec));
console.log(`Exported ${Object.keys(spec.paths).length} paths, ${Object.keys(spec.components.schemas).length} referenced schemas and offline HTML guide`);

import { Router } from "express";
import { randomUUID } from "node:crypto";
import {
  DownloadDriver1099Params, GenerateDriver1099Body, GenerateDriver1099Response,
  GetDriver1099Params, GetDriver1099Response, SaveDriver1099Response,
} from "@workspace/api-zod";
import { documentSummary, generationErrors, money, normalizeTaxInput, render1099 } from "../../services/mta/tax1099.js";
import type { Tax1099Snapshot } from "../../services/mta/tax1099.js";
import type { Tax1099Store } from "../../services/mta/tax1099Store.js";

export function createTax1099Router(store: Tax1099Store) {
  const router = Router();
  const base = "/mta/drivers/:id/tax/1099-nec/:year";
  router.use(base, (req, res, next) => {
    res.set("Cache-Control", "no-store, private");
    res.set("Pragma", "no-cache");
    res.set("X-Content-Type-Options", "nosniff");
    if (!req.session?.authenticated) {
      res.status(401).json({ error: "Please log in." }); return;
    }
    // Tax records require an explicit financial role, not the legacy role fallback.
    if (req.session.role !== "administrator" && req.session.role !== "financial_manager") {
      res.status(403).json({ error: "1099 documents require Administrator or Financial Manager access. Sign in again if your session predates roles." }); return;
    }
    const origin = req.get("origin");
    if (origin) {
      try {
        if (new URL(origin).hostname !== req.hostname) {
          res.status(403).json({ error: "Cross-origin access to tax records is not allowed." }); return;
        }
      } catch {
        res.status(403).json({ error: "Invalid request origin." }); return;
      }
    }
    next();
  });

  // Validate before any database access; year enum requires numeric conversion.
  router.use(base, async (req, res, next): Promise<void> => {
    const parsed = GetDriver1099Params.safeParse({ ...req.params, year: Number(req.params.year) });
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid driver or unsupported tax year. Supported IRS templates: 2025, 2026." }); return;
    }
    if (!await store.driverExists(parsed.data.id)) {
      res.status(404).json({ error: "Driver not found." }); return;
    }
    res.locals.taxParams = parsed.data;
    next();
  });

  router.get(base, async (_req, res): Promise<void> => {
    const { id, year } = GetDriver1099Params.parse(res.locals.taxParams);
    const [draft, documents] = await Promise.all([store.draft(id, year), store.documents(id, year)]);
    res.json(GetDriver1099Response.parse({
      driverId: id, year, draft,
      documents: documents.map(documentSummary),
    }));
  });

  router.put(base, async (req, res): Promise<void> => {
    const { id, year } = GetDriver1099Params.parse(res.locals.taxParams);
    const parsed = GenerateDriver1099Body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid tax fields. Use plain amounts with at most two decimals, a nine-digit payer EIN, and only four recipient TIN digits." }); return;
    }
    // Review must be renewed when generating, never carried over from a saved draft.
    const input = { ...normalizeTaxInput(parsed.data), reviewed: false };
    await store.saveDraft(id, year, input);
    res.json(SaveDriver1099Response.parse(input));
  });

  router.post(base + "/documents", async (req, res): Promise<void> => {
    const { id, year } = GetDriver1099Params.parse(res.locals.taxParams);
    const parsed = GenerateDriver1099Body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid tax fields. Check amounts, lengths and TIN digits." }); return;
    }
    const input = normalizeTaxInput(parsed.data);
    const errors = generationErrors(input, year);
    if (input.corrected && (await store.documents(id, year)).length === 0) {
      errors.push("Generate the original recipient copy before creating a corrected version.");
    }
    if (errors.length) {
      res.status(400).json({ error: errors.join(" ") }); return;
    }
    const snapshot: Tax1099Snapshot = {
      id: randomUUID(), driverId: id, year, input,
      createdAt: new Date().toISOString(),
      createdByRole: req.session.role!,
      corrected: input.corrected, compensation: money(input.compensation),
      filingStatus: "not_filed",
    };
    // Preflight field fit and template mapping BEFORE recording a successful version.
    try {
      await render1099(snapshot);
    } catch {
      res.status(422).json({ error: "Could not fit the tax information on the IRS form. Shorten long address/name fields using the spelling or abbreviations in your tax records." }); return;
    }
    await store.generate(snapshot);
    req.log?.info({ driverId: id, year, documentId: snapshot.id }, "Generated 1099-NEC recipient copy; not filed with IRS");
    res.status(201).json(GenerateDriver1099Response.parse(documentSummary(snapshot)));
  });

  router.get(base + "/documents/:documentId/pdf", async (req, res): Promise<void> => {
    const parsed = DownloadDriver1099Params.safeParse({ ...req.params, year: Number(req.params.year) });
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid document identifier." }); return;
    }
    const { id, year, documentId } = parsed.data;
    const snapshot = await store.document(id, year, documentId);
    if (!snapshot || snapshot.driverId !== id || snapshot.year !== year) {
      res.status(404).json({ error: "Document not found for this driver and year." }); return;
    }
    const bytes = await render1099(snapshot);
    res.type("application/pdf");
    res.set("Content-Disposition", `attachment; filename="1099-NEC_${year}_driver-${id}_${documentId}.pdf"`);
    res.send(Buffer.from(bytes));
  });

  // Database exceptions may contain taxpayer data. Never log or echo the error object.
  router.use(base, (_error: unknown, req: import("express").Request, res: import("express").Response, _next: import("express").NextFunction) => {
    req.log?.error("1099 operation failed; tax payload and database error details omitted");
    res.status(500).json({ error: "Unable to process the tax document. No IRS filing was performed. Please retry." });
  });
  return router;
}

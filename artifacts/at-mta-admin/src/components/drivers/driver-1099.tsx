import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  useGetDriver1099,
  getGetDriver1099QueryKey,
  useSaveDriver1099,
  useGenerateDriver1099,
  downloadDriver1099,
  type Tax1099Input,
  type Tax1099Document,
  type Tax1099StateLine,
} from "@workspace/api-client-react"
import { toast } from "sonner"
import { format } from "date-fns"
import { FileText, Download, Save, AlertTriangle, Lock, RefreshCw, ExternalLink, Plus, Trash2, Info } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuth } from "@/hooks/use-auth"

type Year = 2025 | 2026
const YEARS: Year[] = [2025, 2026]
const IRS_URL = "https://www.irs.gov/forms-pubs/about-form-1099-nec"
const AMOUNT_RE = /^(\d{1,9}(\.\d{1,2})?)?$/

function defaultYear(): Year {
  const prior = new Date().getFullYear() - 1
  return prior >= 2026 ? 2026 : 2025
}

function emptyForm(driverName: string): Tax1099Input {
  return {
    payerName: "", payerStreet: "", payerCity: "", payerState: "", payerZip: "", payerPhone: "", payerTin: "",
    recipientName: driverName, recipientStreet: "", recipientCity: "", recipientState: "", recipientZip: "",
    recipientTinLast4: "", recipientTinType: "ssn",
    compensation: "", cashTips: "", occupationCode: "", overtime: "", federalWithheld: "",
    stateLines: [], corrected: false, reviewed: false,
  }
}

function errStatus(e: unknown): number | undefined {
  return typeof e === "object" && e !== null && "status" in e ? Number((e as { status: unknown }).status) : undefined
}

function errMessage(e: unknown, fallback: string): string {
  const s = errStatus(e)
  if (s === 403) return "You do not have permission for this action."
  if (typeof e === "object" && e !== null && "data" in e) {
    const d = (e as { data: unknown }).data
    if (d && typeof d === "object" && "error" in d && typeof (d as { error: unknown }).error === "string") return (d as { error: string }).error
  }
  return fallback
}

function normalizeForYear(f: Tax1099Input, year: Year): Tax1099Input {
  if (year === 2026) return f
  return { ...f, cashTips: "", overtime: "", occupationCode: "" }
}

function formatErrors(f: Tax1099Input, year: Year): string[] {
  const e: string[] = []
  const textFields = [f.payerName, f.payerStreet, f.payerCity, f.payerPhone, f.recipientName, f.recipientStreet, f.recipientCity, f.payerZip, f.recipientZip, ...f.stateLines.map(l => l.payerStateNumber)]
  if (textFields.some(t => /[^\x20-\x7E]/.test(t))) e.push("Use plain ASCII characters only (no accents or special symbols).")
  if (f.payerTin && !/^\d{9}$/.test(f.payerTin)) e.push("Payer EIN must be exactly 9 digits.")
  if (f.recipientTinLast4 && !/^\d{4}$/.test(f.recipientTinLast4)) e.push("Recipient TIN must be the last 4 digits only.")
  if (f.payerState && !/^[A-Z]{2}$/.test(f.payerState)) e.push("Payer state must be a 2-letter code.")
  if (f.recipientState && !/^[A-Z]{2}$/.test(f.recipientState)) e.push("Recipient state must be a 2-letter code.")
  const amounts: [string, string][] = [["Compensation", f.compensation], ["Federal withholding", f.federalWithheld]]
  if (year === 2026) amounts.push(["Cash tips", f.cashTips], ["Overtime", f.overtime])
  f.stateLines.forEach((l, i) => amounts.push([`State line ${i + 1} withheld`, l.withheld], [`State line ${i + 1} income`, l.income]))
  for (const [n, v] of amounts) if (!AMOUNT_RE.test(v)) e.push(`${n}: use a plain amount like 12345.67 (no commas).`)
  if (year === 2026 && f.occupationCode && !/^\d{3}(,\d{3})?$/.test(f.occupationCode)) e.push("Occupation code must be 3 digits, or two separated by a comma (123,456).")
  return e
}

function generateErrors(f: Tax1099Input, year: Year): string[] {
  const e = formatErrors(f, year)
  const req: [string, string][] = [
    ["Payer name", f.payerName], ["Payer street", f.payerStreet], ["Payer city", f.payerCity], ["Payer state", f.payerState],
    ["Payer ZIP", f.payerZip], ["Payer phone", f.payerPhone], ["Payer EIN", f.payerTin],
    ["Recipient name", f.recipientName], ["Recipient street", f.recipientStreet], ["Recipient city", f.recipientCity],
    ["Recipient state", f.recipientState], ["Recipient ZIP", f.recipientZip], ["Recipient TIN last 4", f.recipientTinLast4],
    ["Compensation (box 1)", f.compensation],
  ]
  for (const [n, v] of req) if (!v.trim()) e.push(`${n} is required.`)
  for (const z of [f.payerZip, f.recipientZip]) if (z && !/^\d{5}(-\d{4})?$/.test(z)) { e.push("ZIP codes must be US format (12345 or 12345-6789)."); break }
  if (year === 2026 && Number(f.cashTips || 0) > 0 && !f.occupationCode) e.push("Occupation code is required when cash tips are reported.")
  if (!f.reviewed) e.push("Accountant review must be confirmed.")
  return e
}

function safeFilename(name: string, year: number, corrected: boolean) {
  const base = name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "driver"
  return `1099-NEC-CopyB-${year}-${base}${corrected ? "-corrected" : ""}.pdf`
}

type Driver1099Props = {
  driverId: number
  driverName: string
  onDirtyChange: (dirty: boolean) => void
  onBusyChange: (busy: boolean) => void
}

export function Driver1099({ driverId, driverName, onDirtyChange, onBusyChange }: Driver1099Props) {
  const { role, isLoading } = useAuth()
  const allowed = role === "administrator" || role === "financial_manager"
  return (
    <section className="space-y-3" data-testid="section-driver-1099">
      <div className="flex items-center justify-between border-b pb-1">
        <h4 className="text-sm font-medium flex items-center gap-1.5"><FileText className="h-4 w-4 text-primary" /> Annual Tax Document (1099-NEC)</h4>
      </div>
      {isLoading ? <Skeleton className="h-24 w-full" /> : !allowed ? (
        <div className="rounded-md border border-dashed bg-muted/50 p-3 text-xs text-muted-foreground flex gap-2" data-testid="text-1099-restricted">
          <Lock className="h-4 w-4 shrink-0 mt-0.5" />
          <span>Contractor tax documents contain sensitive payment and taxpayer data. Only administrators and financial managers can view or prepare them.</span>
        </div>
      ) : <Driver1099Editor driverId={driverId} driverName={driverName} onDirtyChange={onDirtyChange} onBusyChange={onBusyChange} />}
    </section>
  )
}

function Driver1099Editor({ driverId, driverName, onDirtyChange, onBusyChange }: Driver1099Props) {
  const queryClient = useQueryClient()
  const [year, setYear] = React.useState<Year>(defaultYear)
  const [form, setForm] = React.useState<Tax1099Input>(() => emptyForm(driverName))
  const [dirty, setDirty] = React.useState(false)
  const [issues, setIssues] = React.useState<string[]>([])
  const [downloadingId, setDownloadingId] = React.useState<string | null>(null)
  const initializedFor = React.useRef<Year | null>(null)

  const query = useGetDriver1099(driverId, year, { query: { enabled: !!driverId, queryKey: getGetDriver1099QueryKey(driverId, year), staleTime: 0 } })
  const save = useSaveDriver1099()
  const generate = useGenerateDriver1099()

  React.useEffect(() => {
    if (query.data && initializedFor.current !== year) {
      initializedFor.current = year
      setForm(query.data.draft ? { ...emptyForm(driverName), ...query.data.draft } : emptyForm(driverName))
      setDirty(false)
      setIssues([])
    }
  }, [query.data, year, driverName])

  React.useEffect(() => {
    if (!dirty) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = "" }
    window.addEventListener("beforeunload", h)
    return () => window.removeEventListener("beforeunload", h)
  }, [dirty])

  const switchYear = (y: Year) => {
    if (y === year || busy || downloadingId) return
    if (dirty && !window.confirm("You have unsaved 1099 edits. Discard them and switch year?")) return
    initializedFor.current = null
    setDirty(false)
    setIssues([])
    setYear(y)
  }

  const set = <K extends keyof Tax1099Input>(k: K, v: Tax1099Input[K]) => {
    setForm(f => ({ ...f, [k]: v, reviewed: k === "reviewed" ? (v as boolean) : false }))
    setDirty(true)
  }
  const setLine = (i: number, k: keyof Tax1099StateLine, v: string) => {
    setForm(f => ({ ...f, reviewed: false, stateLines: f.stateLines.map((l, j) => j === i ? { ...l, [k]: v } : l) }))
    setDirty(true)
  }

  const is2026 = year === 2026
  const busy = save.isPending || generate.isPending
  React.useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])
  React.useEffect(() => { onBusyChange(busy || !!downloadingId) }, [busy, downloadingId, onBusyChange])
  const invalidate = () => queryClient.invalidateQueries({ queryKey: getGetDriver1099QueryKey(driverId, year) })

  const doDownload = async (doc: Tax1099Document) => {
    setDownloadingId(doc.id)
    try {
      const blob = await downloadDriver1099(driverId, doc.year as Year, doc.id, { responseType: "blob" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = safeFilename(driverName, doc.year, doc.corrected)
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) {
      toast.error(errMessage(e, "Could not download the PDF."))
    } finally {
      setDownloadingId(null)
    }
  }

  const onSave = () => {
    const errs = formatErrors(form, year)
    setIssues(errs)
    if (errs.length) return
        save.mutate({ id: driverId, year, data: normalizeForYear(form, year) }, {
      onSuccess: (saved) => {
        setForm({ ...emptyForm(driverName), ...saved, reviewed: false })
        setDirty(false)
        toast.success(`${year} draft saved`)
        invalidate()
      },
      onError: (e) => toast.error(errMessage(e, "Could not save draft.")),
    })
  }

  const onGenerate = () => {
    const errs = generateErrors(form, year)
    setIssues(errs)
    if (errs.length) return
    generate.mutate({ id: driverId, year, data: normalizeForYear(form, year) }, {
      onSuccess: (doc) => {
        setForm(f => ({ ...f, reviewed: false }))
        setDirty(false)
        toast.success("Copy B PDF generated")
        invalidate()
        void doDownload(doc)
      },
      onError: (e) => toast.error(errMessage(e, "Could not generate the document.")),
    })
  }


  return (
    <div className="space-y-3">
      <div className="rounded-md border border-amber-300/70 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs space-y-1.5" data-testid="text-1099-explainer">
        <div className="flex items-center gap-1.5 font-medium text-amber-900 dark:text-amber-200"><Info className="h-3.5 w-3.5" /> Recipient Copy B only — not IRS e-filing</div>
        <p className="text-amber-900/80 dark:text-amber-200/80">
          This produces a printable 1099-NEC Copy B PDF with IRS recipient instructions for the driver. It does not file or submit anything to the IRS or any state. Use the driver's W-9 and confirmed actual payments made to the driver — not broker fares or trip totals.
        </p>
        <a href={IRS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-amber-900 dark:text-amber-200 underline underline-offset-2" data-testid="link-irs-1099">
          IRS: About Form 1099-NEC <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">Tax year</span>
        <div className="inline-flex rounded-md border p-0.5 bg-muted/50">
          {YEARS.map(y => (
            <button key={y} type="button" disabled={busy || !!downloadingId} onClick={() => switchYear(y)} data-testid={`button-1099-year-${y}`}
              className={`px-2.5 py-0.5 text-xs rounded font-mono transition-colors ${y === year ? "bg-card shadow-sm text-foreground font-semibold" : "text-muted-foreground hover:text-foreground"} disabled:opacity-50 disabled:cursor-not-allowed`}>
              {y}
            </button>
          ))}
        </div>
        <span className="text-[10px] text-muted-foreground">Supported IRS templates: 2025, 2026. Future years require an updated form.</span>
        {dirty && <Badge variant="outline" className="ml-auto text-[10px] border-amber-400 text-amber-700 dark:text-amber-300" data-testid="status-1099-unsaved">Unsaved</Badge>}
      </div>

      {query.isLoading ? (
        <div className="space-y-2"><Skeleton className="h-8 w-full" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>
      ) : query.isError ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs flex items-start gap-2" data-testid="status-1099-error">
          <AlertTriangle className="h-4 w-4 text-destructive shrink-0" />
          <div className="flex-1">
            <div>{errStatus(query.error) === 403 ? "You do not have permission to view this driver's tax documents." : "Could not load 1099 data."}</div>
            {errStatus(query.error) !== 403 && (
              <Button size="sm" variant="outline" className="mt-2 h-7" onClick={() => query.refetch()} data-testid="button-1099-retry">
                <RefreshCw className="h-3 w-3 mr-1" /> Retry
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <fieldset disabled={busy} className="space-y-3 min-w-0 disabled:opacity-70" data-testid="fieldset-1099-form">
          <p className="text-[10px] text-muted-foreground">US addresses only. Use 2-letter state codes and US ZIP codes.</p>
          <Group title="Payer (your company)">
            <F label="Name" className="col-span-2" v={form.payerName} max={80} on={v => set("payerName", v)} id="payer-name" />
            <F label="Street" className="col-span-2" v={form.payerStreet} max={80} on={v => set("payerStreet", v)} id="payer-street" />
            <F label="City" v={form.payerCity} max={40} on={v => set("payerCity", v)} id="payer-city" />
            <div className="grid grid-cols-2 gap-2">
              <F label="State" v={form.payerState} max={2} on={v => set("payerState", v.toUpperCase())} id="payer-state" mono />
              <F label="ZIP" v={form.payerZip} max={10} on={v => set("payerZip", v)} id="payer-zip" mono />
            </div>
            <F label="Phone" v={form.payerPhone} max={25} on={v => set("payerPhone", v)} id="payer-phone" />
            <F label="EIN (9 digits)" v={form.payerTin} max={9} on={v => set("payerTin", v.replace(/\D/g, ""))} id="payer-tin" mono inputMode="numeric" />
          </Group>

          <Group title="Recipient (from W-9)">
            <F label="Name" className="col-span-2" v={form.recipientName} max={80} on={v => set("recipientName", v)} id="recipient-name" />
            <F label="Street" className="col-span-2" v={form.recipientStreet} max={80} on={v => set("recipientStreet", v)} id="recipient-street" />
            <F label="City" v={form.recipientCity} max={40} on={v => set("recipientCity", v)} id="recipient-city" />
            <div className="grid grid-cols-2 gap-2">
              <F label="State" v={form.recipientState} max={2} on={v => set("recipientState", v.toUpperCase())} id="recipient-state" mono />
              <F label="ZIP" v={form.recipientZip} max={10} on={v => set("recipientZip", v)} id="recipient-zip" mono />
            </div>
            <div className="space-y-1">
              <Label className="text-[11px] text-muted-foreground">TIN type</Label>
              <select value={form.recipientTinType} onChange={e => set("recipientTinType", e.target.value as Tax1099Input["recipientTinType"])}
                className="h-8 w-full rounded-md border bg-card px-2 text-xs" data-testid="select-recipient-tin-type">
                <option value="ssn">SSN</option>
                <option value="ein">EIN</option>
              </select>
            </div>
            <F label="TIN last 4 only" v={form.recipientTinLast4} max={4} on={v => set("recipientTinLast4", v.replace(/\D/g, ""))} id="recipient-tin-last4" mono inputMode="numeric" placeholder="1234" />
            <p className="col-span-2 text-[10px] text-muted-foreground -mt-1">Never enter the full SSN. The PDF shows only the last four digits.</p>
          </Group>

          <Group title="Amounts (USD, no commas)">
            <F label={is2026 ? "Box 1a Nonemployee compensation" : "Box 1 Nonemployee compensation"} className="col-span-2" v={form.compensation} on={v => set("compensation", v)} id="compensation" mono inputMode="decimal" placeholder="0.00" />
            {is2026 && (
              <>
                <F label="Cash tips" v={form.cashTips} on={v => set("cashTips", v)} id="cash-tips" mono inputMode="decimal" placeholder="0.00" />
                <F label="Overtime" v={form.overtime} on={v => set("overtime", v)} id="overtime" mono inputMode="decimal" placeholder="0.00" />
                <F label="Occupation code" v={form.occupationCode} max={7} on={v => set("occupationCode", v)} id="occupation-code" mono placeholder="123 or 123,456" />
                <p className="col-span-2 text-[10px] text-muted-foreground">2026: tips and overtime are portions already INCLUDED in box 1a compensation, not added to it. An occupation code is required when tips are above zero.</p>
              </>
            )}
            <F label="Box 4 Federal tax withheld (optional)" className="col-span-2" v={form.federalWithheld} on={v => set("federalWithheld", v)} id="federal-withheld" mono inputMode="decimal" placeholder="0.00" />
          </Group>

          <div className="rounded-md border bg-card p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">State lines (optional, max 2)</span>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={form.stateLines.length >= 2}
                onClick={() => { setForm(f => ({ ...f, reviewed: false, stateLines: [...f.stateLines, { state: "", payerStateNumber: "", withheld: "", income: "" }] })); setDirty(true) }}
                data-testid="button-add-state-line"><Plus className="h-3 w-3 mr-1" /> Add</Button>
            </div>
            {form.stateLines.map((l, i) => (
              <div key={i} className="grid grid-cols-[3rem_1fr_1fr_1fr_auto] gap-1.5 items-end">
                <F label="State" v={l.state} max={2} on={v => setLine(i, "state", v.toUpperCase())} id={`state-${i}`} mono />
                <F label="Payer state no." v={l.payerStateNumber} max={20} on={v => setLine(i, "payerStateNumber", v)} id={`state-number-${i}`} mono />
                <F label="Withheld" v={l.withheld} on={v => setLine(i, "withheld", v)} id={`state-withheld-${i}`} mono inputMode="decimal" />
                <F label="Income" v={l.income} on={v => setLine(i, "income", v)} id={`state-income-${i}`} mono inputMode="decimal" />
                <Button type="button" size="icon" variant="ghost" className="h-8 w-8" data-testid={`button-remove-state-line-${i}`}
                  onClick={() => { setForm(f => ({ ...f, reviewed: false, stateLines: f.stateLines.filter((_, j) => j !== i) })); setDirty(true) }}>
                  <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                </Button>
              </div>
            ))}
          </div>

          <div className="space-y-2 rounded-md border bg-muted/40 p-2.5">
            <label className="flex items-start gap-2 text-xs cursor-pointer">
              <Checkbox checked={form.corrected} onCheckedChange={v => set("corrected", v === true)} data-testid="checkbox-1099-corrected" className="mt-0.5" />
              <span><span className="font-medium">Corrected</span> — mark this copy as a correction of a previously issued form.</span>
            </label>
            <label className="flex items-start gap-2 text-xs cursor-pointer">
              <Checkbox checked={form.reviewed} onCheckedChange={v => set("reviewed", v === true)} data-testid="checkbox-1099-reviewed" className="mt-0.5" />
              <span><span className="font-medium">Reviewed by accountant</span> — figures match the W-9 and confirmed payments. Any edit clears this.</span>
            </label>
          </div>

          </fieldset>

          {issues.length > 0 && (
            <ul className="rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive space-y-0.5 list-disc pl-6" data-testid="list-1099-issues">
              {issues.map(m => <li key={m}>{m}</li>)}
            </ul>
          )}

          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={onSave} disabled={busy || !dirty} data-testid="button-1099-save">
              <Save className="h-3.5 w-3.5 mr-1.5" /> {save.isPending ? "Saving..." : "Save draft"}
            </Button>
            <Button size="sm" className="flex-1" onClick={onGenerate} disabled={busy} data-testid="button-1099-generate">
              <FileText className="h-3.5 w-3.5 mr-1.5" /> {generate.isPending ? "Generating..." : "Generate Copy B PDF"}
            </Button>
          </div>

          <div className="space-y-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Generated documents — {year}</span>
            {!query.data?.documents.length ? (
              <div className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground" data-testid="text-1099-no-documents">No PDFs generated for {year} yet.</div>
            ) : (
              <ul className="divide-y rounded-md border bg-card">
                {query.data.documents.map(d => (
                  <li key={d.id} className="flex items-center gap-2 px-2.5 py-2 text-xs" data-testid={`row-1099-document-${d.id}`}>
                    <div className="flex-1 min-w-0">
                      <div className="font-mono font-medium">${d.compensation}</div>
                      <div className="text-muted-foreground">{format(new Date(d.createdAt), "MMM d, yyyy h:mm a")}</div>
                    </div>
                    {d.corrected && <Badge variant="outline" className="text-[10px] border-amber-400 text-amber-700 dark:text-amber-300">Corrected</Badge>}
                    <Badge variant="outline" className="text-[10px] text-muted-foreground">Not filed</Badge>
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Download 1099-NEC recipient copy" disabled={!!downloadingId || busy} onClick={() => doDownload(d)} data-testid={`button-1099-download-${d.id}`}>
                      <Download className={`h-3.5 w-3.5 ${downloadingId === d.id ? "animate-pulse" : ""}`} />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border bg-card p-2.5 space-y-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</span>
      <div className="grid grid-cols-2 gap-2">{children}</div>
    </div>
  )
}

function F({ label, v, on, id, max, mono, className, inputMode, placeholder }: {
  label: string; v: string; on: (v: string) => void; id: string; max?: number; mono?: boolean; className?: string
  inputMode?: "numeric" | "decimal"; placeholder?: string
}) {
  return (
    <div className={`space-y-1 min-w-0 ${className ?? ""}`}>
      <Label htmlFor={`f1099-${id}`} className="text-[11px] text-muted-foreground truncate block">{label}</Label>
      <Input id={`f1099-${id}`} value={v} maxLength={max ?? 12} onChange={e => on(e.target.value)} autoComplete="off"
        inputMode={inputMode} placeholder={placeholder} className={`h-8 text-xs ${mono ? "font-mono" : ""}`} data-testid={`input-1099-${id}`} />
    </div>
  )
}

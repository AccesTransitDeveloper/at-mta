import { useEffect, useMemo, useState } from "react"
import { getListMtaDriversQueryKey, useListMtaDrivers } from "@workspace/api-client-react"
import type { MtaDriver } from "@workspace/api-client-react"
import { ArrowUpRight, Check, Clock3, FileCheck2, MapPin, Phone, Radio, Search, ShieldCheck, WifiOff } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"

const params = { appConnected: true }
const dateTime = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })

function timestamp(value?: string | null) {
  if (!value) return "Not reported"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "Not reported" : dateTime.format(date)
}

function elapsed(value: string | null | undefined, now: number) {
  if (!value) return null
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return null
  const minutes = Math.max(0, Math.floor((now - time) / 60000))
  if (minutes < 1) return "less than 1 min ago"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ${minutes % 60} min ago`
  return `${Math.floor(minutes / 1440)} d ago`
}

function coordinates(driver: MtaDriver) {
  if (driver.lat == null || driver.lng == null || !driver.lat.trim() || !driver.lng.trim()) return null
  const lat = Number(driver.lat)
  const lng = Number(driver.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
  return { lat, lng }
}

function gpsState(driver: MtaDriver, now: number) {
  const position = coordinates(driver)
  const time = driver.locationUpdatedAt ? new Date(driver.locationUpdatedAt).getTime() : NaN
  if (!position) return "unavailable" as const
  if (!Number.isFinite(time) || time > now + 60000 || now - time > 120000) return "stale" as const
  return "recent" as const
}

function DriverCard({ driver, now }: { driver: MtaDriver; now: number }) {
  const position = coordinates(driver)
  const gps = gpsState(driver, now)
  const onTrip = driver.activeTripId != null
  const hasOffer = driver.activeOfferTripId != null
  const offerExpired = hasOffer && driver.offerExpiresAt && new Date(driver.offerExpiresAt).getTime() < now
  const phone = driver.phone?.trim()
  const tel = phone?.replace(/[^\d+]/g, "")

  return (
    <article className="group border-b border-border last:border-b-0 bg-card hover:bg-[#f6f9f9] transition-colors" data-testid={`card-app-driver-${driver.id}`}>
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(210px,1.35fr)_minmax(150px,.9fr)_minmax(178px,1fr)_minmax(168px,1fr)_minmax(165px,.9fr)] gap-x-6 gap-y-5 px-5 py-5 sm:px-7">
        <div className="flex items-start gap-3.5 min-w-0">
          <div className="h-10 w-10 shrink-0 rounded-xl bg-[#dcebed] text-[#195771] flex items-center justify-center font-semibold text-sm" aria-hidden="true">
            {driver.name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase() || "—"}
          </div>
          <div className="min-w-0">
            <div className="font-semibold text-[15px] leading-tight text-foreground truncate" data-testid={`text-app-driver-name-${driver.id}`}>{driver.name || "Name unavailable"}</div>
            <div className="mt-1 text-xs text-muted-foreground font-mono break-all" data-testid={`text-app-driver-id-${driver.id}`}>Core ID {driver.externalDriverId || "—"}</div>
            <div className="text-[11px] text-muted-foreground mt-1">MTA ID {driver.id}</div>
            <div className="mt-2 text-[11px] text-[#336c65] flex gap-1 items-center" data-testid={`status-consent-${driver.id}`}><Check className="h-3 w-3" /> Consented {timestamp(driver.mtaConsentAcceptedAt)}</div>
          </div>
        </div>

        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-[.13em] text-muted-foreground font-semibold mb-2 xl:hidden">Contact & vehicle</div>
          {tel ? (
            <a href={`tel:${tel}`} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-primary hover:underline underline-offset-4" data-testid={`link-call-driver-${driver.id}`}><Phone className="h-3.5 w-3.5" />{phone}</a>
          ) : <span className="text-[13px] text-muted-foreground">Phone unavailable</span>}
          <div className="text-[13px] mt-2 text-foreground truncate" title={driver.vehicle}>{driver.vehicle || "Vehicle not reported"}</div>
          <div className="text-xs text-muted-foreground mt-0.5">{driver.licensePlate || "Plate not reported"}</div>
          <div className="text-[11px] text-muted-foreground mt-1 break-words">TLC {driver.tlcLicenseNumber || "not reported"}</div>
        </div>

        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-[.13em] text-muted-foreground font-semibold mb-2 xl:hidden">Last reported location</div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-semibold ${gps === "recent" ? "bg-[#e0f1eb] text-[#196a50]" : gps === "stale" ? "bg-[#fff0d9] text-[#926014]" : "bg-muted text-muted-foreground"}`} data-testid={`status-gps-${driver.id}`}>
              <MapPin className="h-3 w-3" />{gps === "recent" ? "Recent GPS" : gps === "stale" ? "Stale GPS" : "GPS unavailable"}
            </span>
          </div>
          {position ? (
            <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${position.lat},${position.lng}`)}`} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex gap-1 items-center text-[12px] font-mono text-primary hover:underline underline-offset-4" data-testid={`link-map-driver-${driver.id}`}>
              {position.lat.toFixed(5)}, {position.lng.toFixed(5)} <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
            </a>
          ) : <p className="mt-2 text-xs text-muted-foreground">Coordinates not available</p>}
          <p className="mt-1 text-[11px] text-muted-foreground" title={timestamp(driver.locationUpdatedAt)}>
            {driver.locationUpdatedAt && elapsed(driver.locationUpdatedAt, now) ? `Reported ${elapsed(driver.locationUpdatedAt, now)}` : "Report time unavailable"}
          </p>
        </div>

        <div>
          <div className="text-[10px] uppercase tracking-[.13em] text-muted-foreground font-semibold mb-2 xl:hidden">App state</div>
          <div className="flex flex-wrap gap-1.5">
            <span className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold ${driver.isOnline ? "bg-[#e0f1eb] text-[#196a50]" : "bg-muted text-muted-foreground"}`} data-testid={`status-online-${driver.id}`}>
              {driver.isOnline ? <Radio className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}{driver.isOnline ? "Online" : "Offline"}
            </span>
            <span className={`inline-flex items-center rounded-md px-2 py-1 text-[11px] font-semibold ${driver.isAvailable ? "bg-[#dcecf4] text-[#205c7c]" : "bg-muted text-muted-foreground"}`} data-testid={`status-available-${driver.id}`}>
              {driver.isAvailable ? "Available" : "Unavailable"}
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">Online state is separate from GPS freshness.</p>
        </div>

        <div>
          <div className="text-[10px] uppercase tracking-[.13em] text-muted-foreground font-semibold mb-2 xl:hidden">Readiness & activity</div>
          <div className={`inline-flex items-center gap-1.5 text-[12px] font-semibold ${driver.coreDocsReady ? "text-[#196a50]" : "text-[#9a5b28]"}`} data-testid={`status-docs-${driver.id}`}>
            <FileCheck2 className="h-3.5 w-3.5" /> {driver.coreDocsReady ? "Docs ready" : "Docs not ready"}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Checked {timestamp(driver.coreDocsUpdatedAt)}</p>
          <div className="mt-2 text-[12px] font-medium text-foreground" data-testid={`status-activity-${driver.id}`}>
            {onTrip ? `On trip #${driver.activeTripId}` : hasOffer ? `${offerExpired ? "Offer recorded" : "Active offer"} · trip #${driver.activeOfferTripId}` : "No active trip or offer"}
          </div>
          {hasOffer && !onTrip && <p className="mt-0.5 text-[11px] text-muted-foreground">Offer expires {timestamp(driver.offerExpiresAt)}</p>}
        </div>
      </div>
    </article>
  )
}

export default function AppConnections() {
  const [search, setSearch] = useState("")
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10000)
    return () => window.clearInterval(timer)
  }, [])
  const { data, isLoading, isError, refetch, isFetching, dataUpdatedAt } = useListMtaDrivers(params, {
    query: { queryKey: getListMtaDriversQueryKey(params), refetchInterval: 10000 },
  })
  const connected = useMemo(() => (data ?? []).filter(driver => driver.mtaConsentAccepted), [data])
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return connected
    return connected.filter(driver => [driver.name, driver.phone, driver.externalDriverId, String(driver.id)].some(value => value?.toLowerCase().includes(query)))
  }, [connected, search])
  const online = connected.filter(driver => driver.isOnline).length
  const available = connected.filter(driver => driver.isAvailable).length
  const recentGps = connected.filter(driver => gpsState(driver, now) === "recent").length
  const docsReady = connected.filter(driver => driver.coreDocsReady).length

  return (
    <div className="min-h-[100dvh] bg-background pb-16">
      <div className="mx-auto max-w-[1560px] px-4 sm:px-7 lg:px-10 pt-7 sm:pt-9">
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[.16em] text-primary mb-4"><ShieldCheck className="h-3.5 w-3.5" /> MTA Integration <span className="text-border">/</span> Driver app</div>
        <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-5">
          <div>
            <h1 className="text-[32px] sm:text-[38px] font-semibold tracking-[-.045em] leading-[1.12] text-foreground">App connections</h1>
            <p className="text-[13px] sm:text-sm text-muted-foreground mt-2 max-w-[640px] leading-relaxed">Drivers who currently consent to MTA in the Core driver app. A read-only view of contact, last reported position, and operational state.</p>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground pb-1" data-testid="status-app-refresh">
            <span className={`h-2 w-2 rounded-full ${isError ? "bg-[#c57a35]" : "bg-[#48a482]"}`} />
            {isError ? "Updates interrupted" : `Auto-updates every 10 sec${dataUpdatedAt ? ` · Last checked ${timestamp(new Date(dataUpdatedAt).toISOString())}` : ""}`}
          </div>
        </div>

        <div className="mt-8 rounded-xl overflow-hidden border border-[#1d4050] bg-[#173544] text-[#eaf2f1]">
          <div className="grid grid-cols-2 lg:grid-cols-5">
            {[
              { label: "Consented drivers", value: connected.length, note: "Core app MTA enabled" },
              { label: "Online", value: online, note: "App-reported state" },
              { label: "Available", value: available, note: "App-reported state" },
              { label: "Recent GPS", value: recentGps, note: "Reported within 2 min" },
              { label: "Docs ready", value: docsReady, note: "Core document check" },
            ].map((item, index) => (
              <div key={item.label} className={`px-5 sm:px-7 py-5 border-[#ffffff1b] ${index > 0 ? "border-l" : ""} ${index === 4 ? "col-span-2 lg:col-span-1 border-t lg:border-t-0 lg:border-l" : ""} ${index === 2 ? "border-l-0 lg:border-l border-t lg:border-t-0" : ""} ${index === 3 ? "border-t lg:border-t-0" : ""}`}>
                <div className="text-[10px] uppercase tracking-[.15em] font-semibold text-[#abc6ca]">{item.label}</div>
                <div className="text-[30px] sm:text-[34px] font-semibold tracking-[-.05em] leading-none mt-3 tabular-nums" data-testid={`text-summary-${item.label.toLowerCase().replace(/\s/g, "-")}`}>{isLoading ? <span className="block h-8 w-12 bg-[#ffffff24] rounded animate-pulse" /> : !data ? "—" : item.value}</div>
                <div className="text-[11px] text-[#abc6ca] mt-2">{item.note}</div>
              </div>
            ))}
          </div>
        </div>

        <section className="mt-9" aria-label="Connected drivers">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-4">
            <div>
              <div className="flex items-baseline gap-2.5">
                <h2 className="text-lg font-semibold tracking-[-.025em] text-foreground">Connected drivers</h2>
                {!isLoading && !isError && <span className="text-xs font-mono text-muted-foreground" data-testid="text-result-count">{filtered.length} / {connected.length}</span>}
              </div>
              <p className="text-xs text-muted-foreground mt-1">Only drivers with current MTA consent appear here.</p>
            </div>
            <div className="relative w-full sm:w-[295px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
              <Input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search name, phone or ID" aria-label="Search connected drivers" className="pl-9 bg-card h-10 text-sm" data-testid="input-search-app-drivers" />
            </div>
          </div>

          {isError && <div className="mb-4 rounded-lg border border-[#ecd6b6] bg-[#fff8ec] px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3" role="alert" data-testid="status-app-error">
            <p className="text-sm text-[#745027]">{data ? "Could not update drivers. Showing the last available snapshot; statuses may be out of date." : "Could not load connected drivers. Check your connection and try again."}</p>
            <Button size="sm" variant="outline" onClick={() => refetch()} disabled={isFetching} data-testid="button-retry-app-drivers">Try again</Button>
          </div>}

          <div className="rounded-xl border border-border bg-card overflow-hidden shadow-[0_4px_24px_rgba(30,60,70,.04)]">
            <div className="hidden xl:grid grid-cols-[minmax(210px,1.35fr)_minmax(150px,.9fr)_minmax(178px,1fr)_minmax(168px,1fr)_minmax(165px,.9fr)] gap-x-6 px-7 py-3 bg-[#eaf1f2] border-b border-border text-[10px] uppercase tracking-[.13em] font-semibold text-[#597078]">
              <span>Driver & consent</span><span>Contact & vehicle</span><span>Last reported location</span><span>App state</span><span>Readiness & activity</span>
            </div>
            {isLoading ? (
              <div className="divide-y divide-border" data-testid="status-app-loading">{[0, 1, 2, 3].map(index => <div key={index} className="flex gap-5 px-7 py-6 animate-pulse"><div className="h-10 w-10 rounded-xl bg-muted shrink-0" /><div className="flex-1 space-y-3"><div className="h-3.5 w-40 rounded bg-muted" /><div className="h-3 w-28 rounded bg-muted" /></div><div className="hidden md:block h-7 w-1/3 rounded bg-muted" /></div>)}</div>
            ) : !connected.length && !isError ? (
              <div className="text-center px-6 py-16 sm:py-20" data-testid="status-app-empty"><div className="mx-auto h-12 w-12 rounded-2xl bg-[#eaf1f2] flex items-center justify-center text-primary"><ShieldCheck className="h-5 w-5" /></div><h3 className="mt-4 text-base font-semibold">No connected drivers yet</h3><p className="mt-1.5 text-sm text-muted-foreground max-w-sm mx-auto">Drivers will appear once they accept MTA consent in the Core driver app.</p></div>
            ) : !filtered.length && connected.length ? (
              <div className="text-center px-6 py-14" data-testid="status-app-no-results"><Search className="h-5 w-5 text-muted-foreground mx-auto" /><h3 className="mt-4 text-base font-semibold">No matching drivers</h3><p className="mt-1 text-sm text-muted-foreground">Try a different name, phone number, or ID.</p></div>
            ) : filtered.length ? filtered.map(driver => <DriverCard key={driver.id} driver={driver} now={now} />) : (
              <div className="px-6 py-14 text-center text-sm text-muted-foreground">No driver data available.</div>
            )}
          </div>
          <p className="mt-3 flex items-start gap-1.5 text-[11px] text-muted-foreground leading-relaxed"><Clock3 className="h-3.5 w-3.5 mt-0.5 shrink-0" /> Locations are last reports, not a live map. GPS is stale after 2 minutes; an online driver may still have stale or missing coordinates.</p>
        </section>
      </div>
    </div>
  )
}
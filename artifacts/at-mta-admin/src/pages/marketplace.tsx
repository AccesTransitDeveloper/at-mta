import * as React from "react"
import { BrokerTripData } from "@/components/broker-trip-data"
import {
  useListMtaTrips,
  getListMtaTripsQueryKey,
  useGetMtaTrip,
  getGetMtaTripQueryKey,
  useAssignDriverToTrip,
  useListMtaDrivers,
  getListMtaDriversQueryKey,
} from "@workspace/api-client-react"
import { useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { format, formatDistanceToNow } from "date-fns"
import {
  RefreshCw,
  Loader2,
  CheckCircle2,
  Radio,
  UserCheck,
  MapPin,
  Luggage,
  User,
  Clock,
} from "lucide-react"
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet"
import { toast } from "sonner"

const REFRESH_INTERVAL_MS = 15_000

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—"
  try { return format(new Date(iso), "HH:mm") } catch { return "—" }
}

function fmtDate(iso: string | null | undefined) {
  if (!iso) return "—"
  try { return format(new Date(iso), "MMM d") } catch { return "—" }
}

export default function Marketplace() {
  const queryClient = useQueryClient()
  const [selectedTripId, setSelectedTripId] = React.useState<number | null>(null)
  const [driverIdInput, setDriverIdInput] = React.useState("")
  const [etaInput, setEtaInput] = React.useState("")
  const [isRefreshing, setIsRefreshing] = React.useState(false)

  const queryParams = { status: "pending_match" }

  const { data: trips, isLoading, dataUpdatedAt } = useListMtaTrips(queryParams, {
    query: {
      queryKey: getListMtaTripsQueryKey(queryParams),
      refetchInterval: REFRESH_INTERVAL_MS,
    },
  })
  const lastRefresh = dataUpdatedAt ? new Date(dataUpdatedAt) : new Date()

  const { data: selectedTrip } = useGetMtaTrip(selectedTripId as number, {
    query: {
      enabled: !!selectedTripId,
      queryKey: getGetMtaTripQueryKey(selectedTripId as number),
    },
  })

  const { data: drivers } = useListMtaDrivers(
    { available: true },
    { query: { queryKey: getListMtaDriversQueryKey({ available: true }), refetchInterval: REFRESH_INTERVAL_MS } },
  )

  const assignDriver = useAssignDriverToTrip()

  const handleRefresh = async () => {
    setIsRefreshing(true)
    await queryClient.invalidateQueries({ queryKey: getListMtaTripsQueryKey(queryParams) })
    setIsRefreshing(false)
  }

  const handleAssignDriver = () => {
    if (!selectedTrip || !driverIdInput) return
    assignDriver.mutate(
      { id: selectedTrip.id, data: { driver_id: parseInt(driverIdInput, 10), eta_minutes: etaInput ? parseInt(etaInput, 10) : undefined } },
      {
        onSuccess: () => {
          toast.success("Водитель назначен")
          setDriverIdInput(""); setEtaInput(""); setSelectedTripId(null)
          queryClient.invalidateQueries({ queryKey: getListMtaTripsQueryKey(queryParams) })
        },
        onError: () => toast.error("Не удалось назначить водителя"),
      },
    )
  }

  const availableDrivers = drivers ?? []

  return (
    <div className="flex flex-col h-full">
      {/* Header bar */}
      <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-card shrink-0">
        <div className="flex items-center gap-2">
          <Radio className="h-4 w-4 text-yellow-500 animate-pulse" />
          <span className="font-semibold">Marketplace</span>
          <span className="ml-1 bg-yellow-100 dark:bg-yellow-900/40 text-yellow-700 dark:text-yellow-400 text-xs font-semibold px-2 py-0.5 rounded-full">
            {isLoading ? "…" : (trips?.length ?? 0)} ожидают
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Обновлено {formatDistanceToNow(lastRefresh, { addSuffix: true })}</span>
          <Button variant="outline" size="sm" className="h-7 w-7 p-0" onClick={handleRefresh} disabled={isRefreshing}>
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {isLoading ? (
          <div className="flex items-center justify-center py-24 gap-2 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" /><span>Загрузка…</span>
          </div>
        ) : !trips?.length ? (
          <div className="flex flex-col items-center justify-center py-24 gap-3 text-muted-foreground">
            <CheckCircle2 className="h-10 w-10 text-emerald-400" />
            <p className="font-medium text-foreground">Все поездки распределены</p>
            <p className="text-sm">Новые появятся здесь автоматически</p>
          </div>
        ) : (
          <table className="w-full text-sm border-collapse min-w-[900px]">
            <thead>
              <tr className="bg-muted/60 text-muted-foreground text-xs uppercase tracking-wide border-b border-border">
                <th className="text-left px-3 py-2.5 font-medium w-[110px]">Trip ID</th>
                <th className="text-left px-3 py-2.5 font-medium w-[90px]">Вставлено</th>
                <th className="text-left px-3 py-2.5 font-medium">Клиент</th>
                <th className="text-left px-3 py-2.5 font-medium">Водитель</th>
                <th className="text-left px-3 py-2.5 font-medium">Откуда</th>
                <th className="text-left px-3 py-2.5 font-medium">Куда</th>
                <th className="text-left px-3 py-2.5 font-medium w-[60px]">ETA</th>
                <th className="text-left px-3 py-2.5 font-medium w-[50px]">Заметки</th>
                <th className="text-left px-3 py-2.5 font-medium w-[140px]">Vendor Trip ID</th>
                <th className="text-left px-3 py-2.5 font-medium w-[70px]">Оплата</th>
              </tr>
            </thead>
            <tbody>
              {trips.map((trip, idx) => (
                <tr
                  key={trip.id}
                  className="border-b border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 hover:bg-amber-100 dark:hover:bg-amber-900/30 cursor-pointer transition-colors"
                  onClick={() => setSelectedTripId(trip.id)}
                >
                  {/* Trip ID / Broker badge */}
                  <td className="px-3 py-2.5 align-top">
                    <div className="flex items-center gap-1.5">
                      {idx === 0 && (
                        <div className="w-3 h-3 rounded border-2 border-violet-500 shrink-0" />
                      )}
                      <span className="text-violet-600 dark:text-violet-400 font-semibold text-xs">
                        {trip.broker === "triplink" ? "Marketplace" : trip.broker === "myle" ? "MyLe" : "Sentry"}
                      </span>
                    </div>
                  </td>

                  {/* Inserted time */}
                  <td className="px-3 py-2.5 align-top text-xs tabular-nums">
                    <div>{fmtTime(trip.createdAt as unknown as string)}</div>
                    <div className="text-muted-foreground">{fmtDate(trip.createdAt as unknown as string)}</div>
                  </td>

                  {/* Customer */}
                  <td className="px-3 py-2.5 align-top">
                    <div className="font-medium leading-tight">{trip.passengerName}</div>
                    <div className="text-xs text-muted-foreground">
                      {trip.insuranceType ?? "CTG"} · MTA
                    </div>
                  </td>

                  {/* Driver */}
                  <td className="px-3 py-2.5 align-top">
                    {trip.assignedDriverName ? (
                      <div className="text-xs font-medium">{trip.assignedDriverName}</div>
                    ) : (
                      <span className="text-xs text-muted-foreground italic">—</span>
                    )}
                  </td>

                  {/* Pick Up */}
                  <td className="px-3 py-2.5 align-top max-w-[180px]">
                    <div className="text-xs leading-snug line-clamp-2">{trip.pickupAddress}</div>
                    <div className="text-xs text-muted-foreground tabular-nums mt-0.5">
                      {fmtTime(trip.scheduledTime as unknown as string)}
                    </div>
                  </td>

                  {/* Drop Off */}
                  <td className="px-3 py-2.5 align-top max-w-[180px]">
                    <div className="text-xs leading-snug line-clamp-2">{trip.dropoffAddress}</div>
                    <div className="text-xs text-muted-foreground tabular-nums mt-0.5">—</div>
                  </td>

                  {/* ETA */}
                  <td className="px-3 py-2.5 align-top text-xs tabular-nums">
                    {trip.etaMinutes ? `${trip.etaMinutes} мин` : "—"}
                  </td>

                  {/* Notes icons */}
                  <td className="px-3 py-2.5 align-top">
                    <div className="flex gap-1 text-muted-foreground">
                      <Luggage className="h-4 w-4" />
                      <User className="h-4 w-4" />
                    </div>
                  </td>

                  {/* Vendor Trip ID */}
                  <td className="px-3 py-2.5 align-top font-mono text-xs text-muted-foreground truncate max-w-[140px]">
                    {trip.brokerTripId}
                  </td>

                  {/* Fare / Tolls */}
                  <td className="px-3 py-2.5 align-top text-xs tabular-nums font-medium">
                    {trip.fareCents != null
                      ? `$${(trip.fareCents / 100).toFixed(2)}`
                      : <span className="text-muted-foreground">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* TripLink integration status bar */}
      {!isLoading && (
        <div className="shrink-0 px-5 py-2 border-t border-border bg-muted/30 text-xs text-muted-foreground flex items-center gap-4 flex-wrap">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-green-500 inline-block animate-pulse" />
            TripLink поллер активен · обновляется каждые 30 сек
          </span>
          {trips && trips.length > 0 && (
            <span>
              Последнее поступление:{" "}
              <strong className="text-foreground font-mono">
                {trips[trips.length - 1]?.brokerTripId?.slice(0, 8)}…
              </strong>{" "}
              · {formatDistanceToNow(new Date((trips[trips.length - 1] as any).createdAt), { addSuffix: true })}
            </span>
          )}
          {trips?.some(t => t.pickupAddress === "TripLink pickup") && (
            <span className="ml-auto text-amber-600 dark:text-amber-400 font-medium">
              ⚠ Нет реальных адресов — задача #24 (TripGet обогащение) ещё не задеплоена
            </span>
          )}
        </div>
      )}

      {/* Assignment sheet */}
      <Sheet open={!!selectedTripId} onOpenChange={(open) => !open && setSelectedTripId(null)}>
        <SheetContent className="w-full sm:max-w-md overflow-y-auto">
          {selectedTrip ? (
            <>
              <SheetHeader className="mb-6">
                <SheetTitle>Назначить водителя</SheetTitle>
                <SheetDescription className="font-mono text-xs">{selectedTrip.brokerTripId}</SheetDescription>
              </SheetHeader>

              <div className="space-y-5">
                {/* Trip details */}
                <div className="bg-muted/50 rounded-lg p-4 space-y-3 text-sm">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Клиент</div>
                      <div className="font-medium">{selectedTrip.passengerName}</div>
                      {selectedTrip.passengerPhone && <div className="text-xs text-muted-foreground">{selectedTrip.passengerPhone}</div>}
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Вставлено</div>
                      <div>{fmtTime(selectedTrip.createdAt as unknown as string)}</div>
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Откуда</div>
                    <div className="flex gap-2"><MapPin className="h-3.5 w-3.5 text-primary mt-0.5 shrink-0" /><span>{selectedTrip.pickupAddress}</span></div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Куда</div>
                    <div className="flex gap-2"><MapPin className="h-3.5 w-3.5 text-emerald-500 mt-0.5 shrink-0" /><span>{selectedTrip.dropoffAddress}</span></div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Время поездки</div>
                      <div className="flex items-center gap-1"><Clock className="h-3 w-3" />{fmtTime(selectedTrip.scheduledTime as unknown as string)}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Оплата</div>
                      <div className="font-semibold text-emerald-600 dark:text-emerald-400">
                        {selectedTrip.fareCents != null
                          ? `$${(selectedTrip.fareCents / 100).toFixed(2)}`
                          : "—"}
                      </div>
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground uppercase tracking-wider mb-0.5">Vendor Trip ID</div>
                    <div className="font-mono text-xs truncate">{selectedTrip.brokerTripId}</div>
                  </div>
                </div>

                {/* Available drivers */}
                <BrokerTripData tripId={selectedTrip.id} data={selectedTrip.brokerData} />
                {availableDrivers.length > 0 && (
                  <div>
                    <div className="text-xs text-muted-foreground uppercase tracking-wider mb-2">Доступные водители ({availableDrivers.length})</div>
                    <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                      {availableDrivers.map((d: any) => (
                        <button
                          key={d.id} type="button"
                          className={`w-full text-left rounded-lg border px-3 py-2 text-sm transition-colors hover:border-primary/60 hover:bg-primary/5 ${driverIdInput === String(d.id) ? "border-primary bg-primary/5 font-medium" : "border-border"}`}
                          onClick={() => setDriverIdInput(String(d.id))}
                        >
                          <div className="font-medium">{d.name}</div>
                          <div className="text-xs text-muted-foreground">#{d.id} · {d.vehicleInfo ?? "—"}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Manual input */}
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="driverId" className="text-xs">ID водителя</Label>
                    <Input id="driverId" placeholder="e.g. 1" value={driverIdInput} onChange={(e) => setDriverIdInput(e.target.value)} className="h-9" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="eta" className="text-xs">ETA (минуты)</Label>
                    <Input id="eta" type="number" placeholder="Необязательно" value={etaInput} onChange={(e) => setEtaInput(e.target.value)} className="h-9" />
                  </div>
                </div>

                <Button className="w-full" onClick={handleAssignDriver} disabled={assignDriver.isPending || !driverIdInput}>
                  {assignDriver.isPending ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Назначаем…</> : <><UserCheck className="h-4 w-4 mr-2" />Назначить</>}
                </Button>
              </div>
            </>
          ) : (
            <div className="flex items-center justify-center h-full"><Loader2 className="h-5 w-5 animate-spin" /></div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}

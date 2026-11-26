import * as React from "react"
import {
  useListMtaTrips,
  getListMtaTripsQueryKey,
  useGetMtaTrip,
  getGetMtaTripQueryKey,
  useUpdateMtaTripStatus,
  useAssignDriverToTrip,
  TripStatusUpdateStatus,
  useGetMtaTripPaymentBreakdown,
  getGetMtaTripPaymentBreakdownQueryKey,
  getGetMtaFinanceBreakdownQueryKey,
  useUpdateMtaTripPayment,
} from "@workspace/api-client-react"
import { useQueryClient } from "@tanstack/react-query"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { format } from "date-fns"
import { ArrowRight, Search, SlidersHorizontal, User, MapPin, Clock, Calendar, CheckCircle2, XCircle, Download } from "lucide-react"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { toast } from "sonner"
import { Label } from "@/components/ui/label"
import { useAuth } from "@/hooks/use-auth"
import { BrokerTripData } from "@/components/broker-trip-data"

const STATUS_MAP: Record<string, { color: string, label: string, step: number }> = {
  pending_match: { color: "bg-yellow-500", label: "Pending", step: 1 },
  offered: { color: "bg-blue-500", label: "Offered", step: 2 },
  booked: { color: "bg-indigo-500", label: "Booked", step: 3 },
  driver_arrived: { color: "bg-cyan-500", label: "Arrived", step: 4 },
  trip_started: { color: "bg-green-500", label: "Started", step: 5 },
  trip_completed: { color: "bg-emerald-500", label: "Completed", step: 6 },
  cancelled: { color: "bg-red-500", label: "Cancelled", step: -1 },
}

export default function Trips() {
  const [statusFilter, setStatusFilter] = React.useState<string>("all")
  const [brokerFilter, setBrokerFilter] = React.useState<string>("all")
  const [selectedTripId, setSelectedTripId] = React.useState<number | null>(null)
  
  const queryClient = useQueryClient()
  
  const queryParams: any = {}
  if (statusFilter !== "all") queryParams.status = statusFilter
  if (brokerFilter !== "all") queryParams.broker = brokerFilter
  
  const { data: trips, isLoading } = useListMtaTrips(queryParams, { query: { queryKey: getListMtaTripsQueryKey(queryParams) } })

  const { data: selectedTrip } = useGetMtaTrip(selectedTripId as number, { query: { enabled: !!selectedTripId, queryKey: getGetMtaTripQueryKey(selectedTripId as number) } })
  const { data: paymentBreakdown } = useGetMtaTripPaymentBreakdown(selectedTripId as number, {
    query: {
      enabled: !!selectedTripId,
      queryKey: getGetMtaTripPaymentBreakdownQueryKey(selectedTripId as number),
    },
  })
  const { role } = useAuth()

  const updateStatus = useUpdateMtaTripStatus()
  const assignDriver = useAssignDriverToTrip()
  const updatePayment = useUpdateMtaTripPayment()

  const [driverIdInput, setDriverIdInput] = React.useState("")
  const [etaInput, setEtaInput] = React.useState("")
  const [isExportingTlc, setIsExportingTlc] = React.useState(false)
  const [rateInput, setRateInput] = React.useState("")
  const [copayInput, setCopayInput] = React.useState("")

  React.useEffect(() => {
    if (!paymentBreakdown) return
    setRateInput((paymentBreakdown.rateCents / 100).toFixed(2))
    setCopayInput(((paymentBreakdown.copayCents ?? 0) / 100).toFixed(2))
  }, [paymentBreakdown?.tripId, paymentBreakdown?.rateCents, paymentBreakdown?.copayCents])

  const handleUpdateStatus = (newStatus: TripStatusUpdateStatus) => {
    if (!selectedTrip) return
    updateStatus.mutate({ id: selectedTrip.id, data: { status: newStatus } }, {
      onSuccess: () => {
        toast.success(`Status updated to ${newStatus}`)
        queryClient.invalidateQueries({ queryKey: getGetMtaTripQueryKey(selectedTrip.id) })
        queryClient.invalidateQueries({ queryKey: getListMtaTripsQueryKey(queryParams) })
      },
      onError: (err) => {
        toast.error("Failed to update status")
      }
    })
  }

  const handleAssignDriver = () => {
    if (!selectedTrip || !driverIdInput) return
    assignDriver.mutate({ 
      id: selectedTrip.id, 
      data: { 
        driver_id: parseInt(driverIdInput, 10), 
        eta_minutes: etaInput ? parseInt(etaInput, 10) : undefined 
      } 
    }, {
      onSuccess: () => {
        toast.success("Driver assigned successfully")
        setDriverIdInput("")
        setEtaInput("")
        queryClient.invalidateQueries({ queryKey: getGetMtaTripQueryKey(selectedTrip.id) })
        queryClient.invalidateQueries({ queryKey: getListMtaTripsQueryKey(queryParams) })
      },
      onError: () => toast.error("Failed to assign driver")
    })
  }

  const handleSavePayment = () => {
    if (!selectedTrip) return
    const rateCents = Math.round(Number(rateInput) * 100)
    const copayCents = Math.round(Number(copayInput) * 100)
    if (!Number.isInteger(rateCents) || rateCents < 0 || !Number.isInteger(copayCents) || copayCents < 0) {
      toast.error("Rate and Copay must be valid non-negative amounts")
      return
    }
    updatePayment.mutate({ id: selectedTrip.id, data: { rate_cents: rateCents, copay_cents: copayCents } }, {
      onSuccess: () => {
        toast.success("Payment breakdown updated")
        queryClient.invalidateQueries({ queryKey: getGetMtaTripQueryKey(selectedTrip.id) })
        queryClient.invalidateQueries({ queryKey: getGetMtaTripPaymentBreakdownQueryKey(selectedTrip.id) })
        queryClient.invalidateQueries({ queryKey: getGetMtaFinanceBreakdownQueryKey() })
      },
      onError: () => toast.error("Could not update the payment breakdown"),
    })
  }

  const handleTlcExport = async () => {
    setIsExportingTlc(true)
    try {
      const response = await fetch("/api/mta/trips/tlc-export")
      if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.error || "TLC export failed")
      }

      const disposition = response.headers.get("content-disposition") ?? ""
      const filename = disposition.match(/filename="([^"]+)"/i)?.[1] ?? "B03669_trip-records.csv"
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
      toast.success("TLC trip record downloaded")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "TLC export failed")
    } finally {
      setIsExportingTlc(false)
    }
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Trips</h1>
          <p className="text-muted-foreground mt-1">Manage and monitor all broker trip requests.</p>
        </div>
        <Button variant="outline" onClick={handleTlcExport} disabled={isExportingTlc}>
          <Download className="h-4 w-4 mr-2" />
          {isExportingTlc ? "Exporting…" : "Export TLC CSV"}
        </Button>
      </div>

      <div className="flex flex-col sm:flex-row gap-4 bg-card p-4 rounded-lg border border-border shadow-sm">
        <div className="flex-1 flex items-center gap-2 max-w-sm">
          <Search className="h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search trips..." className="h-9" />
        </div>
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="h-4 w-4 text-muted-foreground" />
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-[160px] h-9">
              <SelectValue placeholder="All Statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Statuses</SelectItem>
              {Object.entries(STATUS_MAP).map(([val, {label}]) => (
                <SelectItem key={val} value={val}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={brokerFilter} onValueChange={setBrokerFilter}>
            <SelectTrigger className="w-[140px] h-9">
              <SelectValue placeholder="All Brokers" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Brokers</SelectItem>
              <SelectItem value="triplink">TripLink</SelectItem>
              <SelectItem value="myle">MyLe</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="bg-card rounded-lg border border-border shadow-sm overflow-hidden">
        <Table>
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead>Trip ID</TableHead>
              <TableHead>Broker</TableHead>
              <TableHead>Passenger</TableHead>
              <TableHead>Route</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Assigned</TableHead>
              <TableHead>Created</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">Loading trips...</TableCell>
              </TableRow>
            ) : !trips?.length ? (
               <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">No trips found matching criteria.</TableCell>
              </TableRow>
            ) : (
              trips.map(trip => {
                const badge = STATUS_MAP[trip.status] || { color: "bg-gray-500", label: trip.status }
                return (
                  <TableRow key={trip.id} className="cursor-pointer hover:bg-muted/50" onClick={() => setSelectedTripId(trip.id)} data-testid={`row-trip-${trip.id}`}>
                    <TableCell className="font-medium font-mono text-xs">{trip.brokerTripId}</TableCell>
                    <TableCell className="capitalize">{trip.broker}</TableCell>
                    <TableCell>
                      <div className="font-medium">{trip.passengerName}</div>
                      <div className="text-xs text-muted-foreground">{trip.passengerPhone}</div>
                    </TableCell>
                    <TableCell className="max-w-[200px] truncate" title={`${trip.pickupAddress} -> ${trip.dropoffAddress}`}>
                      <div className="flex items-center gap-1 text-sm">
                        <span className="truncate">{trip.pickupAddress.split(',')[0]}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                        <span className="truncate">{trip.dropoffAddress.split(',')[0]}</span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge className={`${badge.color} text-white`} variant="default">{badge.label}</Badge>
                    </TableCell>
                    <TableCell>
                      {trip.assignedDriverName ? (
                        <div className="text-sm font-medium">{trip.assignedDriverName}</div>
                      ) : (
                        <span className="text-xs text-muted-foreground italic">Unassigned</span>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                      {format(new Date(trip.createdAt), "MMM d, HH:mm")}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </div>

      <Sheet open={!!selectedTripId} onOpenChange={(open) => !open && setSelectedTripId(null)}>
        <SheetContent className="w-full sm:max-w-md overflow-y-auto">
          {selectedTrip ? (
            <>
              <SheetHeader className="mb-6">
                <SheetTitle>Trip Details</SheetTitle>
                <SheetDescription className="font-mono text-xs">{selectedTrip.brokerTripId}</SheetDescription>
              </SheetHeader>
              
              <div className="space-y-8">
                {/* Status Stepper */}
                <div>
                  <h4 className="text-sm font-medium mb-3">Timeline</h4>
                  <div className="space-y-4 relative before:absolute before:inset-0 before:ml-2.5 before:-translate-x-px md:before:mx-auto md:before:translate-x-0 before:h-full before:w-0.5 before:bg-gradient-to-b before:from-transparent before:via-slate-300 before:to-transparent">
                    {["pending_match", "offered", "booked", "driver_arrived", "trip_started", "trip_completed"].map((s, idx) => {
                      const tripStep = STATUS_MAP[selectedTrip.status]?.step || 0
                      const sStep = STATUS_MAP[s].step
                      const isPast = tripStep >= sStep && tripStep !== -1
                      const isCurrent = tripStep === sStep && tripStep !== -1
                      
                      return (
                        <div key={s} className="relative flex items-center gap-4">
                          <div className={`h-5 w-5 rounded-full border-2 flex items-center justify-center bg-card z-10 shrink-0
                            ${isPast ? 'border-primary' : 'border-muted'}
                            ${isCurrent ? 'border-primary ring-4 ring-primary/20' : ''}
                          `}>
                            {isPast && <div className="h-2 w-2 rounded-full bg-primary" />}
                          </div>
                          <span className={`text-sm ${isCurrent ? 'font-bold text-foreground' : 'text-muted-foreground'}`}>
                            {STATUS_MAP[s].label}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {/* Locations */}
                <div className="space-y-3 bg-muted/50 p-4 rounded-lg">
                  <div className="flex gap-3">
                    <div className="mt-1"><MapPin className="h-4 w-4 text-primary" /></div>
                    <div>
                      <div className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Pickup</div>
                      <div className="text-sm">{selectedTrip.pickupAddress}</div>
                    </div>
                  </div>
                  <div className="ml-1.5 border-l-2 border-dashed border-border h-4"></div>
                  <div className="flex gap-3">
                    <div className="mt-1"><MapPin className="h-4 w-4 text-emerald-500" /></div>
                    <div>
                      <div className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Dropoff</div>
                      <div className="text-sm">{selectedTrip.dropoffAddress}</div>
                    </div>
                  </div>
                </div>

                {/* Passenger */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">Passenger</h4>
                    <div className="text-sm font-medium flex items-center gap-1">
                      <User className="h-3 w-3" />
                      {selectedTrip.passengerName}
                    </div>
                    <div className="text-sm text-muted-foreground">{selectedTrip.passengerPhone}</div>
                  </div>
                  <div>
                    <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-1">Schedule</h4>
                    <div className="text-sm font-medium flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {selectedTrip.scheduledTime ? format(new Date(selectedTrip.scheduledTime), "PP p") : "ASAP"}
                    </div>
                  </div>
                </div>

                {/* Driver Assignment */}
                <BrokerTripData tripId={selectedTrip.id} data={selectedTrip.brokerData} />
                <div>
                  <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">Driver Assignment</h4>
                  {selectedTrip.assignedDriverId ? (
                    <div className="bg-primary/5 p-3 rounded-md border border-primary/20 flex justify-between items-center">
                      <div>
                        <div className="font-medium text-sm text-primary">{selectedTrip.assignedDriverName}</div>
                        <div className="text-xs text-muted-foreground">{selectedTrip.assignedDriverVehicle}</div>
                      </div>
                      <CheckCircle2 className="h-5 w-5 text-primary" />
                    </div>
                  ) : (
                    <div className="bg-muted p-4 rounded-md border border-border space-y-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="driverId" className="text-xs">Driver ID</Label>
                        <Input 
                          id="driverId" 
                          placeholder="e.g. 1" 
                          value={driverIdInput} 
                          onChange={(e) => setDriverIdInput(e.target.value)} 
                          className="h-8"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="eta" className="text-xs">ETA (minutes)</Label>
                        <Input 
                          id="eta" 
                          type="number" 
                          placeholder="Optional" 
                          value={etaInput} 
                          onChange={(e) => setEtaInput(e.target.value)} 
                          className="h-8"
                        />
                      </div>
                      <Button size="sm" className="w-full" onClick={handleAssignDriver} disabled={assignDriver.isPending || !driverIdInput}>
                        {assignDriver.isPending ? "Assigning..." : "Manual Assign"}
                      </Button>
                    </div>
                  )}
                </div>

                {/* Payment Breakdown */}
                <div className="rounded-lg border border-border overflow-hidden">
                  <div className="px-4 py-3 bg-muted/40 border-b border-border">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <h4 className="text-sm font-semibold">Payment Breakdown</h4>
                        <p className="text-xs text-muted-foreground mt-0.5">Rate + Copay = Total Fare</p>
                      </div>
                      {paymentBreakdown?.commissionRateBps != null && (
                        <Badge variant="outline">{(paymentBreakdown.commissionRateBps / 100).toFixed(2)}% commission</Badge>
                      )}
                    </div>
                  </div>
                  {!paymentBreakdown ? (
                    <div className="p-4 text-sm text-muted-foreground">Loading payment breakdown…</div>
                  ) : (
                    <div className="p-4 space-y-3">
                      {role !== "dispatcher" && (role === "administrator" || role === "financial_manager") ? (
                        <div className="grid grid-cols-2 gap-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="trip-rate" className="text-xs">Rate ($)</Label>
                            <Input id="trip-rate" type="number" min="0" step="0.01" value={rateInput} onChange={(event) => setRateInput(event.target.value)} />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="trip-copay" className="text-xs">Copay ($)</Label>
                            <Input id="trip-copay" type="number" min="0" step="0.01" value={copayInput} onChange={(event) => setCopayInput(event.target.value)} />
                          </div>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-3">
                          <PaymentAmount label="Rate" value={paymentBreakdown.rateCents} />
                          <PaymentAmount label="Total Fare" value={paymentBreakdown.totalFareCents} strong />
                        </div>
                      )}
                      {role !== "dispatcher" && <div className="grid grid-cols-3 gap-3">
                        <PaymentAmount label="Total Fare" value={paymentBreakdown.totalFareCents} strong />
                        <PaymentAmount label="AT Commission" value={paymentBreakdown.commissionCents} accent />
                        <PaymentAmount label="Driver Payout" value={paymentBreakdown.driverPayoutCents} strong />
                      </div>}
                      {(role === "administrator" || role === "financial_manager") && (
                        <Button size="sm" className="w-full" onClick={handleSavePayment} disabled={updatePayment.isPending}>
                          {updatePayment.isPending ? "Saving…" : "Save Rate & Copay"}
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {/* Admin Actions */}
                <div className="pt-4 border-t border-border">
                  <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">Override Status</h4>
                  <div className="flex gap-2">
                    <Select onValueChange={(v) => handleUpdateStatus(v as TripStatusUpdateStatus)}>
                      <SelectTrigger className="flex-1">
                        <SelectValue placeholder="Update status to..." />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(TripStatusUpdateStatus).map(([key, val]) => (
                          <SelectItem key={key} value={val}>{STATUS_MAP[val]?.label || val}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

              </div>
            </>
          ) : (
            <div className="flex items-center justify-center h-full">Loading...</div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}

function PaymentAmount({ label, value, strong = false, accent = false }: { label: string, value: number | null | undefined, strong?: boolean, accent?: boolean }) {
  const amount = value == null ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value / 100)
  return (
    <div className="rounded-md bg-muted/50 p-2.5">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={`${strong ? "font-semibold" : "font-medium"} ${accent ? "text-primary" : ""} text-sm mt-0.5`}>{amount}</div>
    </div>
  )
}
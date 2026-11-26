import * as React from "react"
import { useListMtaDrivers, getListMtaDriversQueryKey, useGetMtaDriver, getGetMtaDriverQueryKey, useUpdateMtaDriver, useUpdateDriverLocation, useFindNearbyDrivers, useRegisterMtaDriver } from "@workspace/api-client-react"
import { useQueryClient } from "@tanstack/react-query"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { toast } from "sonner"
import { MapPin, Plus, Search, ShieldCheck, Car, Smartphone, Wifi, Zap } from "lucide-react"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { formatDistanceToNow } from "date-fns"
import { Driver1099 } from "@/components/drivers/driver-1099"

export default function Drivers() {
  const [filter, setFilter] = React.useState<"all"|"available"|"online">("all")
  const [selectedId, setSelectedId] = React.useState<number | null>(null)
  const [taxDirty, setTaxDirty] = React.useState(false)
  const [taxBusy, setTaxBusy] = React.useState(false)

  const selectDriver = (id: number | null) => {
    if (id === selectedId) return
    if (taxBusy) {
      toast.info("Please wait for the tax document operation to finish.")
      return
    }
    if (taxDirty && !window.confirm("Discard unsaved 1099 edits and close this driver profile?")) return
    setTaxDirty(false)
    setSelectedId(id)
  }
  
  const queryClient = useQueryClient()
  
  const queryParams = {
    available: filter === "available" ? true : undefined,
    online: filter === "online" ? true : undefined
  }
  
  const { data: drivers, isLoading } = useListMtaDrivers(queryParams, { query: { queryKey: getListMtaDriversQueryKey(queryParams) } })

  const { data: selected } = useGetMtaDriver(selectedId as number, { query: { enabled: !!selectedId, queryKey: getGetMtaDriverQueryKey(selectedId as number) } })

  const updateDriver = useUpdateMtaDriver()
  const registerDriver = useRegisterMtaDriver()
  const findNearby = useFindNearbyDrivers()
  const updateLocation = useUpdateDriverLocation()

  const [regForm, setRegForm] = React.useState({ externalId: "", name: "", phone: "", vehicle: "", plate: "", tlcLicenseNumber: "" })
  const [regOpen, setRegOpen] = React.useState(false)
  const [tlcLicenseInput, setTlcLicenseInput] = React.useState("")

  const handleRegister = (e: React.FormEvent) => {
    e.preventDefault()
    registerDriver.mutate({ 
      data: { 
        externalDriverId: regForm.externalId,
        name: regForm.name,
        phone: regForm.phone,
        vehicle: regForm.vehicle,
        licensePlate: regForm.plate,
        tlcLicenseNumber: regForm.tlcLicenseNumber,
      } 
    }, {
      onSuccess: () => {
        toast.success("Driver registered successfully")
        setRegOpen(false)
        queryClient.invalidateQueries({ queryKey: getListMtaDriversQueryKey(queryParams) })
      },
      onError: () => toast.error("Failed to register driver")
    })
  }

  const handleToggle = (field: "isAvailable" | "isOnline", val: boolean) => {
    if (!selected) return
    updateDriver.mutate({ id: selected.id, data: { [field]: val } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getGetMtaDriverQueryKey(selected.id) })
        queryClient.invalidateQueries({ queryKey: getListMtaDriversQueryKey(queryParams) })
      }
    })
  }

  React.useEffect(() => {
    setTlcLicenseInput(selected?.tlcLicenseNumber ?? "")
  }, [selected?.id, selected?.tlcLicenseNumber])

  const saveTlcLicenseNumber = () => {
    if (!selected) return
    updateDriver.mutate({ id: selected.id, data: { tlcLicenseNumber: tlcLicenseInput } }, {
      onSuccess: () => {
        toast.success("TLC license number saved")
        queryClient.invalidateQueries({ queryKey: getGetMtaDriverQueryKey(selected.id) })
        queryClient.invalidateQueries({ queryKey: getListMtaDriversQueryKey(queryParams) })
      },
      onError: () => toast.error("Could not save TLC license number"),
    })
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Drivers</h1>
          <p className="text-muted-foreground mt-1">Manage accessible transit fleet and availability.</p>
        </div>
        <Dialog open={regOpen} onOpenChange={setRegOpen}>
          <DialogTrigger asChild>
            <Button>
              <Plus className="h-4 w-4 mr-2" />
              Register Driver
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Register New Driver</DialogTitle>
            </DialogHeader>
            <form onSubmit={handleRegister} className="space-y-4 pt-4">
              <div className="space-y-2">
                <Label>External ID</Label>
                <Input required value={regForm.externalId} onChange={e => setRegForm({...regForm, externalId: e.target.value})} placeholder="ID from internal dispatch system" />
              </div>
              <div className="space-y-2">
                <Label>Full Name</Label>
                <Input required value={regForm.name} onChange={e => setRegForm({...regForm, name: e.target.value})} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Phone</Label>
                  <Input required value={regForm.phone} onChange={e => setRegForm({...regForm, phone: e.target.value})} />
                </div>
                <div className="space-y-2">
                  <Label>License Plate</Label>
                  <Input value={regForm.plate} onChange={e => setRegForm({...regForm, plate: e.target.value})} />
                </div>
              </div>
              <div className="space-y-2">
                <Label>TLC Driver License Number</Label>
                <Input value={regForm.tlcLicenseNumber} onChange={e => setRegForm({...regForm, tlcLicenseNumber: e.target.value})} />
              </div>
              <div className="space-y-2">
                <Label>Vehicle Type</Label>
                <Input required value={regForm.vehicle} onChange={e => setRegForm({...regForm, vehicle: e.target.value})} placeholder="e.g. WAV Minivan" />
              </div>
              <div className="pt-4 flex justify-end">
                <Button type="submit" disabled={registerDriver.isPending}>
                  {registerDriver.isPending ? "Registering..." : "Submit Registration"}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <div className="flex gap-2">
        <Button variant={filter === "all" ? "default" : "outline"} size="sm" onClick={() => setFilter("all")}>All Drivers</Button>
        <Button variant={filter === "online" ? "default" : "outline"} size="sm" onClick={() => setFilter("online")}>Online</Button>
        <Button variant={filter === "available" ? "default" : "outline"} size="sm" onClick={() => setFilter("available")}>Available Now</Button>
      </div>

      <div className="bg-card rounded-lg border border-border shadow-sm overflow-hidden">
        <Table>
          <TableHeader className="bg-muted/50">
            <TableRow>
              <TableHead>Driver</TableHead>
              <TableHead>Vehicle</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Location</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={4} className="text-center py-8">Loading...</TableCell></TableRow>
            ) : !drivers?.length ? (
              <TableRow><TableCell colSpan={4} className="text-center py-8">No drivers found.</TableCell></TableRow>
            ) : (
              drivers.map(d => (
                <TableRow key={d.id} className="cursor-pointer hover:bg-muted/50" onClick={() => selectDriver(d.id)} data-testid={`row-driver-${d.id}`}>
                  <TableCell>
                    <div className="font-medium">{d.name}</div>
                    <div className="text-xs text-muted-foreground font-mono">{d.externalDriverId} • {d.phone}</div>
                  </TableCell>
                  <TableCell>
                    <div className="text-sm flex items-center gap-1"><Car className="h-3 w-3" /> {d.vehicle}</div>
                    {d.licensePlate && <div className="text-xs text-muted-foreground uppercase border inline-block px-1 rounded mt-1">{d.licensePlate}</div>}
                  </TableCell>
                  <TableCell>
                    <div className="flex gap-2">
                      {d.isOnline ? 
                        <Badge variant="outline" className="border-emerald-500 text-emerald-500"><Wifi className="h-3 w-3 mr-1" /> Online</Badge> : 
                        <Badge variant="outline" className="text-muted-foreground">Offline</Badge>}
                      {d.isAvailable && <Badge className="bg-primary hover:bg-primary/90 text-white"><Zap className="h-3 w-3 mr-1" /> Available</Badge>}
                    </div>
                  </TableCell>
                  <TableCell>
                    {d.locationUpdatedAt ? (
                      <div className="text-sm">
                        <div className="flex items-center gap-1"><MapPin className="h-3 w-3 text-muted-foreground" /> {Number(d.lat).toFixed(4)}, {Number(d.lng).toFixed(4)}</div>
                        <div className="text-xs text-muted-foreground ml-4">Updated {formatDistanceToNow(new Date(d.locationUpdatedAt))} ago</div>
                      </div>
                    ) : <span className="text-xs text-muted-foreground italic">No location data</span>}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <Sheet open={!!selectedId} onOpenChange={(open) => !open && selectDriver(null)}>
        <SheetContent className="w-full sm:max-w-md overflow-y-auto">
          {selected ? (
            <>
              <SheetHeader className="mb-6">
                <SheetTitle className="flex items-center gap-2">
                  <ShieldCheck className="h-5 w-5 text-primary" /> 
                  {selected.name}
                </SheetTitle>
                <SheetDescription className="font-mono text-xs">ID: {selected.externalDriverId}</SheetDescription>
              </SheetHeader>

              <div className="space-y-6">
                <div className="bg-muted p-4 rounded-lg space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5">
                      <Label className="text-base">Online Status</Label>
                      <p className="text-xs text-muted-foreground">Driver is logged into the system</p>
                    </div>
                    <Switch checked={selected.isOnline} onCheckedChange={(v) => handleToggle("isOnline", v)} disabled={updateDriver.isPending} />
                  </div>
                  <div className="flex items-center justify-between">
                    <div className="space-y-0.5">
                      <Label className="text-base">Available for Matches</Label>
                      <p className="text-xs text-muted-foreground">Driver can receive trip offers</p>
                    </div>
                    <Switch checked={selected.isAvailable} onCheckedChange={(v) => handleToggle("isAvailable", v)} disabled={updateDriver.isPending} />
                  </div>
                </div>

                <div>
                  <h4 className="text-sm font-medium mb-2 border-b pb-1">Contact & Vehicle</h4>
                  <div className="grid grid-cols-2 gap-4 text-sm mt-3">
                    <div>
                      <span className="text-muted-foreground block text-xs">Phone</span>
                      <span className="font-medium flex items-center gap-1 mt-1"><Smartphone className="h-3 w-3" /> {selected.phone}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground block text-xs">Vehicle</span>
                      <span className="font-medium flex items-center gap-1 mt-1"><Car className="h-3 w-3" /> {selected.vehicle}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground block text-xs">License Plate</span>
                      <span className="font-medium mt-1 inline-block border px-1.5 py-0.5 rounded uppercase">{selected.licensePlate || "N/A"}</span>
                    </div>
                    <div className="col-span-2">
                      <span className="text-muted-foreground block text-xs mb-1">TLC Driver License Number</span>
                      <div className="flex gap-2">
                        <Input
                          value={tlcLicenseInput}
                          onChange={(event) => setTlcLicenseInput(event.target.value)}
                          placeholder="Enter TLC driver license number"
                        />
                        <Button size="sm" onClick={saveTlcLicenseNumber} disabled={updateDriver.isPending}>
                          Save
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>

                <div>
                  <h4 className="text-sm font-medium mb-2 border-b pb-1">Telemetry</h4>
                  <div className="bg-card border rounded-md p-3 text-sm mt-3">
                    {selected.locationUpdatedAt ? (
                      <div className="space-y-2">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Coordinates</span>
                          <span className="font-mono">{selected.lat}, {selected.lng}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Last Ping</span>
                          <span>{formatDistanceToNow(new Date(selected.locationUpdatedAt))} ago</span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-muted-foreground italic text-center py-2">No location telemetry available</div>
                    )}
                  </div>
                </div>

                <Driver1099 key={selected.id} driverId={selected.id} driverName={selected.name} onDirtyChange={setTaxDirty} onBusyChange={setTaxBusy} />
              </div>
            </>
          ) : (
            <div>Loading...</div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
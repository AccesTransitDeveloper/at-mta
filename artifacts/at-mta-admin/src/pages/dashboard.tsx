import * as React from "react"
import { useGetCommissionSummary, useListMtaTrips, useListMtaDrivers, getGetCommissionSummaryQueryKey, getListMtaTripsQueryKey, getListMtaDriversQueryKey } from "@workspace/api-client-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Car, DollarSign, Activity, Users, ArrowRight } from "lucide-react"
import { format } from "date-fns"
import { Link } from "wouter"
import { Button } from "@/components/ui/button"

function formatCents(cents: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)
}

function getStatusBadge(status: string) {
  const map: Record<string, { color: string, label: string }> = {
    pending_match: { color: "bg-yellow-500 hover:bg-yellow-600 text-white", label: "Pending" },
    offered: { color: "bg-blue-500 hover:bg-blue-600 text-white", label: "Offered" },
    booked: { color: "bg-indigo-500 hover:bg-indigo-600 text-white", label: "Booked" },
    driver_arrived: { color: "bg-cyan-500 hover:bg-cyan-600 text-white", label: "Arrived" },
    trip_started: { color: "bg-green-500 hover:bg-green-600 text-white", label: "Started" },
    trip_completed: { color: "bg-emerald-500 hover:bg-emerald-600 text-white", label: "Completed" },
    cancelled: { color: "bg-red-500 hover:bg-red-600 text-white", label: "Cancelled" },
  }
  const match = map[status] || { color: "bg-gray-500 text-white", label: status }
  return <Badge className={match.color} variant="default">{match.label}</Badge>
}

export default function Dashboard() {
  const { data: summary, isLoading: loadingSummary } = useGetCommissionSummary({} as any, { query: { queryKey: getGetCommissionSummaryQueryKey({}) } })
  const { data: trips, isLoading: loadingTrips } = useListMtaTrips({ limit: 10 }, { query: { queryKey: getListMtaTripsQueryKey({ limit: 10 }) } })
  const { data: drivers, isLoading: loadingDrivers } = useListMtaDrivers({ available: true, online: true }, { query: { queryKey: getListMtaDriversQueryKey({ available: true, online: true }) } })

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Command Center</h1>
          <p className="text-muted-foreground mt-1">Real-time overview of the MTA integration.</p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Total Trips</CardTitle>
            <Car className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{loadingSummary ? "-" : summary?.totalTrips || 0}</div>
            <p className="text-xs text-muted-foreground mt-1">Total broker trips processed</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Commission Earned</CardTitle>
            <DollarSign className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{loadingSummary ? "-" : formatCents(summary?.totalCommissionCents || 0)}</div>
            <p className="text-xs text-muted-foreground mt-1">15% AT commission on fare</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Active Drivers</CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{loadingDrivers ? "-" : drivers?.length || 0}</div>
            <p className="text-xs text-muted-foreground mt-1">Online and available now</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium">Pending Match</CardTitle>
            <Activity className="h-4 w-4 text-yellow-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {loadingTrips ? "-" : trips?.filter(t => t.status === "pending_match").length || 0}
            </div>
            <p className="text-xs text-muted-foreground mt-1">Trips awaiting assignment</p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Recent Activity</CardTitle>
            <CardDescription>Latest broker trips in the system</CardDescription>
          </div>
          <Button variant="outline" size="sm" asChild>
            <Link href="/trips">View all trips</Link>
          </Button>
        </CardHeader>
        <CardContent>
          {loadingTrips ? (
            <div className="py-8 text-center text-muted-foreground text-sm">Loading activity...</div>
          ) : !trips?.length ? (
            <div className="py-8 text-center text-muted-foreground text-sm">No recent activity.</div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Trip ID</TableHead>
                  <TableHead>Broker</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Passenger</TableHead>
                  <TableHead>Route</TableHead>
                  <TableHead className="text-right">Time</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {trips.map(trip => (
                  <TableRow key={trip.id}>
                    <TableCell className="font-medium font-mono text-xs">{trip.brokerTripId}</TableCell>
                    <TableCell className="capitalize">{trip.broker}</TableCell>
                    <TableCell>{getStatusBadge(trip.status)}</TableCell>
                    <TableCell>{trip.passengerName}</TableCell>
                    <TableCell className="max-w-[200px] truncate" title={`${trip.pickupAddress} -> ${trip.dropoffAddress}`}>
                      <div className="flex items-center gap-1 text-xs">
                        <span className="truncate">{trip.pickupAddress.split(',')[0]}</span>
                        <ArrowRight className="h-3 w-3 shrink-0" />
                        <span className="truncate">{trip.dropoffAddress.split(',')[0]}</span>
                      </div>
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground text-xs whitespace-nowrap">
                      {format(new Date(trip.createdAt), "HH:mm:ss")}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
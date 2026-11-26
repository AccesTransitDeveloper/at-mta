import * as React from "react"
import {
  getGetMtaFinanceBreakdownQueryKey,
  getGetMtaFinanceSettingsQueryKey,
  getListMtaBrokerPaymentSettingsQueryKey,
  useGetMtaFinanceBreakdown,
  useGetMtaFinanceSettings,
  useListMtaBrokerPaymentSettings,
  useUpdateMtaBrokerPaymentSettings,
  useUpdateMtaFinanceSettings,
} from "@workspace/api-client-react"
import { useQueryClient } from "@tanstack/react-query"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { Download, DollarSign, HandCoins, Landmark, Save, Settings2, WalletCards } from "lucide-react"
import { toast } from "sonner"
import { useAuth } from "@/hooks/use-auth"

const BROKERS = ["triplink", "myle", "sentry"] as const

function formatMoney(cents: number | null | undefined) {
  if (cents == null) return "—"
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100)
}

function dollarsToCents(value: string): number | null {
  if (!/^\d*(\.\d{0,2})?$/.test(value) || value === "") return null
  const cents = Math.round(Number(value) * 100)
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null
}

export default function Finance() {
  const queryClient = useQueryClient()
  const { role } = useAuth()
  const [broker, setBroker] = React.useState("all")
  const [startDate, setStartDate] = React.useState("")
  const [endDate, setEndDate] = React.useState("")
  const [commissionPercent, setCommissionPercent] = React.useState("")
  const [copayInputs, setCopayInputs] = React.useState<Record<string, string>>({})
  const [isExporting, setIsExporting] = React.useState(false)

  const breakdownParams = React.useMemo(() => ({
    ...(broker === "all" ? {} : { broker }),
    ...(startDate ? { start_date: startDate } : {}),
    ...(endDate ? { end_date: endDate } : {}),
  }), [broker, startDate, endDate])

  const { data: breakdown, isLoading: isLoadingBreakdown } = useGetMtaFinanceBreakdown(
    breakdownParams,
    { query: { queryKey: getGetMtaFinanceBreakdownQueryKey(breakdownParams) } },
  )
  const { data: settings } = useGetMtaFinanceSettings({
    query: { queryKey: getGetMtaFinanceSettingsQueryKey() },
  })
  const { data: brokerSettings } = useListMtaBrokerPaymentSettings({
    query: {
      queryKey: getListMtaBrokerPaymentSettingsQueryKey(),
      enabled: role !== "dispatcher",
    },
  })
  const updateFinanceSettings = useUpdateMtaFinanceSettings()
  const updateBrokerSettings = useUpdateMtaBrokerPaymentSettings()

  React.useEffect(() => {
    if (settings?.commissionRateBps != null) {
      setCommissionPercent((settings.commissionRateBps / 100).toFixed(2))
    }
  }, [settings])

  React.useEffect(() => {
    if (!brokerSettings) return
    setCopayInputs((current) => {
      const next = { ...current }
      for (const setting of brokerSettings) {
        if (next[setting.broker] === undefined) {
          next[setting.broker] = (setting.defaultCopayCents / 100).toFixed(2)
        }
      }
      return next
    })
  }, [brokerSettings])

  const refreshFinance = () => {
    queryClient.invalidateQueries({ queryKey: getGetMtaFinanceBreakdownQueryKey() })
    queryClient.invalidateQueries({ queryKey: getGetMtaFinanceSettingsQueryKey() })
    queryClient.invalidateQueries({ queryKey: getListMtaBrokerPaymentSettingsQueryKey() })
  }

  const saveCommissionRate = () => {
    const value = Number(commissionPercent)
    const commissionRateBps = Math.round(value * 100)
    if (!Number.isFinite(value) || commissionRateBps < 0 || commissionRateBps > 10000) {
      toast.error("Enter a commission rate from 0% to 100%")
      return
    }
    updateFinanceSettings.mutate({ data: { commission_rate_bps: commissionRateBps } }, {
      onSuccess: () => {
        toast.success("Commission rate updated")
        refreshFinance()
      },
      onError: () => toast.error("Could not update the commission rate"),
    })
  }

  const saveBrokerCopay = (brokerName: string) => {
    const defaultCopayCents = dollarsToCents(copayInputs[brokerName] ?? "")
    if (defaultCopayCents == null) {
      toast.error("Enter a valid non-negative Copay")
      return
    }
    updateBrokerSettings.mutate({ broker: brokerName, data: { default_copay_cents: defaultCopayCents } }, {
      onSuccess: () => {
        toast.success(`${brokerName} default Copay saved`)
        refreshFinance()
      },
      onError: () => toast.error("Could not update the broker Copay"),
    })
  }

  const exportFinanceCsv = async () => {
    setIsExporting(true)
    try {
      const search = new URLSearchParams(breakdownParams).toString()
      const response = await fetch(`/api/mta/finance/export${search ? `?${search}` : ""}`)
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(body?.error ?? "Finance export failed")
      }
      const disposition = response.headers.get("content-disposition") ?? ""
      const filename = disposition.match(/filename="([^"]+)"/i)?.[1] ?? "at-mta-finance.csv"
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
      toast.success("Internal Finance CSV downloaded")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Finance export failed")
    } finally {
      setIsExporting(false)
    }
  }

  const canEdit = settings?.canEdit ?? false
  const canViewFinancials = breakdown?.canViewFinancials ?? settings?.role !== "dispatcher"

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-foreground">Finance &amp; Commission</h1>
          <p className="text-muted-foreground mt-1">MTA payment breakdown, Copay defaults, and internal financial reporting.</p>
        </div>
        {canEdit && (
          <Button onClick={exportFinanceCsv} variant="outline" disabled={isExporting}>
            <Download className="h-4 w-4 mr-2" />
            {isExporting ? "Exporting…" : "Export Finance CSV"}
          </Button>
        )}
      </div>

      <div className={`grid grid-cols-1 md:grid-cols-2 ${canViewFinancials ? "xl:grid-cols-5" : ""} gap-4`}>
        <SummaryCard title="Rate" value={formatMoney(breakdown?.totals.rateCents)} icon={<Landmark className="h-4 w-4" />} />
        {canViewFinancials && <SummaryCard title="Copay" value={formatMoney(breakdown?.totals.copayCents)} icon={<HandCoins className="h-4 w-4" />} />}
        <SummaryCard title="Total Fare" value={formatMoney(breakdown?.totals.totalFareCents)} icon={<DollarSign className="h-4 w-4" />} />
        {canViewFinancials && <SummaryCard title="AT Commission" value={formatMoney(breakdown?.totals.commissionCents)} icon={<WalletCards className="h-4 w-4" />} accent />}
        {canViewFinancials && <SummaryCard title="Driver Payout" value={formatMoney(breakdown?.totals.driverPayoutCents)} icon={<HandCoins className="h-4 w-4" />} />}
      </div>

      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="text-base">Report filters</CardTitle>
          <CardDescription>Filter the payment breakdown by broker and order creation period.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col md:flex-row gap-3">
          <Select value={broker} onValueChange={setBroker}>
            <SelectTrigger className="w-full md:w-44"><SelectValue placeholder="All brokers" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All brokers</SelectItem>
              {BROKERS.map((item) => <SelectItem value={item} key={item}>{item === "myle" ? "MyLe" : item === "triplink" ? "TripLink" : "Sentry"}</SelectItem>)}
            </SelectContent>
          </Select>
          <div className="flex flex-1 gap-3">
            <div className="grid gap-1.5 flex-1">
              <Label htmlFor="finance-start">From</Label>
              <Input id="finance-start" type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} />
            </div>
            <div className="grid gap-1.5 flex-1">
              <Label htmlFor="finance-end">To</Label>
              <Input id="finance-end" type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} />
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle>Payment Breakdown</CardTitle>
          <CardDescription>Rate + Copay = Total Fare. Commission is rounded to the cent before calculating Driver Payout.</CardDescription>
        </CardHeader>
        <CardContent className="p-0 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-6">Trip</TableHead>
                <TableHead>Broker</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                {canViewFinancials && <TableHead className="text-right">Copay</TableHead>}
                <TableHead className="text-right">Total Fare</TableHead>
                {canViewFinancials && <TableHead className="text-right">AT Commission</TableHead>}
                {canViewFinancials && <TableHead className="pr-6 text-right">Driver Payout</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoadingBreakdown ? (
                <TableRow><TableCell colSpan={canViewFinancials ? 7 : 4} className="text-center py-10">Loading payment breakdown…</TableCell></TableRow>
              ) : !breakdown?.records.length ? (
                <TableRow><TableCell colSpan={canViewFinancials ? 7 : 4} className="text-center py-10 text-muted-foreground">No MTA orders match this period.</TableCell></TableRow>
              ) : (
                <>
                  {breakdown.records.map((record) => (
                    <TableRow key={record.tripId}>
                      <TableCell className="pl-6 font-mono text-xs font-medium">{record.brokerTripId}</TableCell>
                      <TableCell className="capitalize"><Badge variant="outline">{record.broker}</Badge></TableCell>
                      <TableCell className="text-right">{formatMoney(record.rateCents)}</TableCell>
                      {canViewFinancials && <TableCell className="text-right">{formatMoney(record.copayCents)}</TableCell>}
                      <TableCell className="text-right font-semibold">{formatMoney(record.totalFareCents)}</TableCell>
                      {canViewFinancials && <TableCell className="text-right text-primary font-semibold">{formatMoney(record.commissionCents)}</TableCell>}
                      {canViewFinancials && <TableCell className="pr-6 text-right font-semibold">{formatMoney(record.driverPayoutCents)}</TableCell>}
                    </TableRow>
                  ))}
                  <TableRow className="bg-muted/60 hover:bg-muted/60 font-semibold">
                    <TableCell colSpan={2} className="pl-6">Total</TableCell>
                    <TableCell className="text-right">{formatMoney(breakdown.totals.rateCents)}</TableCell>
                    {canViewFinancials && <TableCell className="text-right">{formatMoney(breakdown.totals.copayCents)}</TableCell>}
                    <TableCell className="text-right">{formatMoney(breakdown.totals.totalFareCents)}</TableCell>
                    {canViewFinancials && <TableCell className="text-right text-primary">{formatMoney(breakdown.totals.commissionCents)}</TableCell>}
                    {canViewFinancials && <TableCell className="pr-6 text-right">{formatMoney(breakdown.totals.driverPayoutCents)}</TableCell>}
                  </TableRow>
                </>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {canEdit && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Settings2 className="h-4 w-4" />Payment settings</CardTitle>
            <CardDescription>These defaults apply to MTA trips without an order-specific Copay override.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6 lg:grid-cols-4">
            <div className="space-y-2">
              <Label htmlFor="commission-rate">AT Commission (%)</Label>
              <div className="flex gap-2">
                <Input id="commission-rate" inputMode="decimal" value={commissionPercent} onChange={(event) => setCommissionPercent(event.target.value)} />
                <Button size="icon" onClick={saveCommissionRate} disabled={updateFinanceSettings.isPending} title="Save commission rate">
                  <Save className="h-4 w-4" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">Default is 15.00%. Existing booked trips keep their assigned rate.</p>
            </div>
            {BROKERS.map((brokerName) => (
              <div className="space-y-2" key={brokerName}>
                <Label htmlFor={`copay-${brokerName}`}>{brokerName === "myle" ? "MyLe" : brokerName === "triplink" ? "TripLink" : "Sentry"} Default Copay ($)</Label>
                <div className="flex gap-2">
                  <Input
                    id={`copay-${brokerName}`}
                    inputMode="decimal"
                    placeholder="0.00"
                    value={copayInputs[brokerName] ?? ""}
                    onChange={(event) => setCopayInputs((current) => ({ ...current, [brokerName]: event.target.value }))}
                  />
                  <Button size="icon" onClick={() => saveBrokerCopay(brokerName)} disabled={updateBrokerSettings.isPending} title={`Save ${brokerName} default Copay`}>
                    <Save className="h-4 w-4" />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">Passengers pay this cash amount directly to the driver.</p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

function SummaryCard({
  title,
  value,
  icon,
  accent = false,
}: {
  title: string
  value: string
  icon: React.ReactNode
  accent?: boolean
}) {
  return (
    <Card className={accent ? "border-primary/30 bg-primary/5" : ""}>
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        <span className={accent ? "text-primary" : "text-muted-foreground"}>{icon}</span>
      </CardHeader>
      <CardContent><div className={accent ? "text-2xl font-bold text-primary" : "text-2xl font-bold"}>{value}</div></CardContent>
    </Card>
  )
}
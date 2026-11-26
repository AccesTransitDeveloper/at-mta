import * as React from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import {
  getListMtaBrokerPaymentSettingsQueryKey,
  useListMtaBrokerPaymentSettings,
  useUpdateMtaBrokerPaymentSettings,
} from "@workspace/api-client-react"
import { useAuth } from "@/hooks/use-auth"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Network, Server, Shield, TerminalSquare, Copy, CheckCircle2,
  RefreshCw, Activity, Clock, Loader2, ChevronDown, ChevronUp,
  AlertTriangle, Wifi, WifiOff, KeyRound, MessageSquare, Save, WalletCards,
} from "lucide-react"

// ─── Types ────────────────────────────────────────────────────────────────────

interface SentryStatus {
  ok: boolean
  broker: string
  apiKeyConfigured: boolean
  tripsReceived: number
  lastTripAt: string | null
}

interface TripLinkStreamStatus {
  connected: boolean
  connectAttempts: number
  lastConnectedAt: string | null
  lastEventAt: string | null
  lastError: string | null
  tripsReceived: number
}

interface TripLinkStatus {
  stream: TripLinkStreamStatus
  poller: { running: boolean; lastPollAt: string | null; tripsImported: number }
  booking: { probeComplete: boolean; discoveredMethod: string | null }
}

interface MyleSocketStatus {
  running: boolean
  connected: boolean
  needsReauth: boolean
  connectAttempts: number
  lastConnectedAt: string | null
  lastEventAt: string | null
  lastError: string | null
  tripsReceived: number
  tokenExpiresAt: string | null
}

interface MylePollerStatus {
  running: boolean
  needsReauth: boolean
  restDisabled: boolean
  restDisabledReason: string | null
  lastPollAt: string | null
  lastPollError: string | null
  pollCount: number
  tripsImported: number
}

interface MyleStatus {
  authenticated: boolean
  poller: MylePollerStatus
  socket: MyleSocketStatus
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function timeAgo(iso: string | null): string {
  if (!iso) return "Never"
  const diff = Date.now() - new Date(iso).getTime()
  if (diff < 60_000) return "Just now"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function formatExpiry(iso: string | null): string {
  if (!iso) return "Unknown"
  const exp = new Date(iso)
  const diff = exp.getTime() - Date.now()
  if (diff <= 0) return "Expired"
  const h = Math.floor(diff / 3_600_000)
  const m = Math.floor((diff % 3_600_000) / 60_000)
  if (h > 24) return `${Math.floor(h / 24)}d ${h % 24}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

// ─── MyLe Card ────────────────────────────────────────────────────────────────

function MyleCard() {
  const queryClient = useQueryClient()

  // OTP flow state
  const [otpStep, setOtpStep] = React.useState<"idle" | "requested" | "verifying">("idle")
  const [otpCode, setOtpCode] = React.useState("")
  const [otpMsg, setOtpMsg] = React.useState<string | null>(null)
  const [otpError, setOtpError] = React.useState<string | null>(null)

  const { data, isLoading, refetch } = useQuery<MyleStatus>({
    queryKey: ["myle-status"],
    queryFn: () => fetch("/api/mta/myle/status").then((r) => r.json()),
    refetchInterval: 15_000,
    staleTime: 10_000,
  })

  const socket = data?.socket
  const poller = data?.poller
  const needsReauth = socket?.needsReauth || poller?.needsReauth
  const isConnected = socket?.connected
  const isExpired = socket?.tokenExpiresAt
    ? new Date(socket.tokenExpiresAt).getTime() < Date.now()
    : false

  // Request OTP
  const requestOtp = useMutation({
    mutationFn: () =>
      fetch("/api/mta/myle/auth/request", { method: "POST" }).then((r) => r.json()),
    onSuccess: (res: { ok: boolean; message?: string }) => {
      if (res.ok) {
        setOtpStep("requested")
        setOtpMsg(res.message ?? "SMS sent")
        setOtpError(null)
      } else {
        setOtpError(res.message ?? "Failed to send SMS")
      }
    },
    onError: () => setOtpError("Network error"),
  })

  // Verify OTP
  const verifyOtp = useMutation({
    mutationFn: (code: string) =>
      fetch("/api/mta/myle/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      }).then((r) => r.json()),
    onSuccess: (res: { ok: boolean; message?: string }) => {
      if (res.ok) {
        setOtpStep("idle")
        setOtpCode("")
        setOtpMsg(null)
        setOtpError(null)
        queryClient.invalidateQueries({ queryKey: ["myle-status"] })
        refetch()
      } else {
        setOtpError(res.message ?? "Verification failed")
      }
    },
    onError: () => setOtpError("Network error"),
  })

  // Manual sync
  const manualSync = useMutation({
    mutationFn: () =>
      fetch("/api/mta/myle/sync", { method: "POST" }).then((r) => r.json()),
    onSuccess: () => refetch(),
  })

  const statusBadge = isLoading ? (
    <Badge variant="outline" className="text-muted-foreground">
      <Loader2 className="h-3 w-3 mr-1 animate-spin" />Loading
    </Badge>
  ) : needsReauth || isExpired ? (
    <Badge variant="outline" className="text-amber-600 border-amber-300 bg-amber-50">
      <AlertTriangle className="h-3 w-3 mr-1" />Re-auth needed
    </Badge>
  ) : isConnected ? (
    <Badge className="bg-emerald-500 hover:bg-emerald-600">
      <span className="inline-block h-2 w-2 rounded-full bg-white mr-1.5 animate-pulse" />
      Connected
    </Badge>
  ) : (
    <Badge variant="outline" className="text-muted-foreground">
      <WifiOff className="h-3 w-3 mr-1" />Disconnected
    </Badge>
  )

  return (
    <Card className={needsReauth || isExpired ? "border-amber-300" : isConnected ? "border-primary/20 shadow-sm" : ""}>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Wifi className="h-5 w-5 text-primary" />
            <CardTitle>MyLe</CardTitle>
          </div>
          {statusBadge}
        </div>
        <CardDescription>
          Dispatch broker — real-time Socket.IO
          {socket?.tokenExpiresAt && !needsReauth && (
            <span className="ml-2 text-xs">
              · token expires in <span className="font-medium">{formatExpiry(socket.tokenExpiresAt)}</span>
            </span>
          )}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Re-auth warning */}
        {(needsReauth || isExpired) && otpStep === "idle" && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 space-y-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
              <div className="text-sm text-amber-800">
                <p className="font-medium">Re-authentication required</p>
                <p className="text-xs mt-0.5 text-amber-700">
                  {socket?.lastError ?? "The session token has expired or was rejected."}
                </p>
              </div>
            </div>
            <Button
              size="sm"
              className="w-full bg-amber-600 hover:bg-amber-700 text-white"
              onClick={() => requestOtp.mutate()}
              disabled={requestOtp.isPending}
            >
              {requestOtp.isPending
                ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />Sending SMS…</>
                : <><MessageSquare className="h-3.5 w-3.5 mr-1.5" />Send SMS Code</>
              }
            </Button>
          </div>
        )}

        {/* OTP input step */}
        {otpStep === "requested" && (
          <div className="rounded-md border border-blue-200 bg-blue-50 px-4 py-3 space-y-3">
            <div className="flex items-center gap-2 text-sm text-blue-800 font-medium">
              <KeyRound className="h-4 w-4" />
              Enter the code from SMS
            </div>
            {otpMsg && (
              <p className="text-xs text-blue-700">{otpMsg}</p>
            )}
            <div className="flex gap-2">
              <Input
                placeholder="000000"
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.trim())}
                className="font-mono text-center tracking-widest text-lg h-10 bg-white"
                maxLength={8}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter" && otpCode.length > 0) verifyOtp.mutate(otpCode)
                }}
              />
              <Button
                onClick={() => verifyOtp.mutate(otpCode)}
                disabled={!otpCode || verifyOtp.isPending}
                className="shrink-0"
              >
                {verifyOtp.isPending
                  ? <Loader2 className="h-4 w-4 animate-spin" />
                  : "Verify"
                }
              </Button>
            </div>
            {otpError && <p className="text-xs text-red-600">{otpError}</p>}
            <button
              className="text-xs text-blue-600 underline"
              onClick={() => { setOtpStep("idle"); setOtpError(null) }}
            >
              Cancel
            </button>
          </div>
        )}

        {/* Stats grid */}
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-muted-foreground block">Socket</span>
            <span className={`font-medium text-xs ${isConnected ? "text-emerald-600" : "text-muted-foreground"}`}>
              {isLoading ? "—" : isConnected ? "✓ Connected" : "○ Disconnected"}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">Trips via Socket</span>
            <span className="font-semibold text-lg">{isLoading ? "—" : (socket?.tripsReceived ?? 0)}</span>
          </div>
          <div>
            <span className="text-muted-foreground block">Last Event</span>
            <span className="font-medium flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              {isLoading ? "—" : timeAgo(socket?.lastEventAt ?? null)}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">REST Fallback</span>
            <span className={`font-medium text-xs ${poller?.restDisabled ? "text-muted-foreground" : "text-emerald-600"}`}>
              {isLoading ? "—" : poller?.restDisabled ? "○ Disabled (403)" : "✓ Active"}
            </span>
          </div>
        </div>

        {/* REST disabled notice */}
        {poller?.restDisabled && (
          <p className="text-xs text-muted-foreground bg-muted/50 rounded px-3 py-2">
            {poller.restDisabledReason}
          </p>
        )}

        {/* Actions */}
        <div className="pt-3 border-t border-border flex items-center gap-2">
          {!needsReauth && otpStep === "idle" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => requestOtp.mutate()}
              disabled={requestOtp.isPending}
              className="flex-1"
            >
              {requestOtp.isPending
                ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />Sending…</>
                : "Re-authenticate"
              }
            </Button>
          )}
          {poller?.restDisabled && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => manualSync.mutate()}
              disabled={manualSync.isPending}
              title="Test if full_access is now granted"
              className={needsReauth || otpStep !== "idle" ? "flex-1" : ""}
            >
              {manualSync.isPending
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : "Test REST"
              }
            </Button>
          )}
          <Button variant="ghost" size="icon" onClick={() => refetch()} title="Refresh">
            <RefreshCw className="h-4 w-4" />
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

// ─── Sentry Status Card ───────────────────────────────────────────────────────

function SentryCard() {
  const [testOutput, setTestOutput] = React.useState<string | null>(null)
  const [testLoading, setTestLoading] = React.useState(false)
  const [testOpen, setTestOpen] = React.useState(false)

  const { data, isLoading, dataUpdatedAt, refetch } = useQuery<SentryStatus>({
    queryKey: ["sentry-status"],
    queryFn: () => fetch("/api/sentry/status").then((r) => r.json()),
    refetchInterval: 30_000,
    staleTime: 10_000,
  })

  const hasEverReceived = data && data.tripsReceived > 0

  async function handleTest() {
    setTestLoading(true)
    setTestOpen(true)
    try {
      const res = await fetch("/api/sentry/work-shifts")
      const text = await res.text()
      setTestOutput(text)
    } catch (e) {
      setTestOutput(`Error: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setTestLoading(false)
    }
  }

  return (
    <Card className="border-primary/20 shadow-sm">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="h-5 w-5 text-primary" />
            <CardTitle>Sentry NEMT</CardTitle>
          </div>
          {isLoading ? (
            <Badge variant="outline" className="text-muted-foreground">
              <Loader2 className="h-3 w-3 mr-1 animate-spin" />Loading
            </Badge>
          ) : hasEverReceived ? (
            <Badge className="bg-emerald-500 hover:bg-emerald-600">
              <span className="inline-block h-2 w-2 rounded-full bg-white mr-1.5 animate-pulse" />
              Connected
            </Badge>
          ) : (
            <Badge variant="outline" className="text-amber-600 border-amber-300 bg-amber-50">
              <span className="inline-block h-2 w-2 rounded-full bg-amber-400 mr-1.5" />
              Waiting
            </Badge>
          )}
        </div>
        <CardDescription>
          NEMT broker — webhook receiver active
          {dataUpdatedAt ? (
            <span className="ml-2 text-xs text-muted-foreground/60">
              · updated {timeAgo(new Date(dataUpdatedAt).toISOString())}
            </span>
          ) : null}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-muted-foreground block">Trips Received</span>
            <span className="font-semibold text-lg">
              {isLoading ? "—" : (data?.tripsReceived ?? 0)}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">Last Trip</span>
            <span className="font-medium flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              {isLoading ? "—" : timeAgo(data?.lastTripAt ?? null)}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">API Key</span>
            <span className={`font-medium text-xs ${data?.apiKeyConfigured ? "text-emerald-600" : "text-red-500"}`}>
              {isLoading ? "—" : data?.apiKeyConfigured ? "✓ Configured" : "✗ Missing"}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">Webhook</span>
            <span className="font-medium text-xs text-emerald-600">✓ Listening</span>
          </div>
        </div>

        <div className="pt-3 border-t border-border flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleTest}
            disabled={testLoading}
            className="flex-1"
          >
            {testLoading
              ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />Testing…</>
              : "Test Work-Shifts Endpoint"
            }
          </Button>
          <Button variant="ghost" size="icon" onClick={() => refetch()} title="Refresh">
            <RefreshCw className="h-4 w-4" />
          </Button>
        </div>

        {testOutput !== null && (
          <div className="rounded-md border border-border overflow-hidden text-xs">
            <button
              className="w-full flex items-center justify-between px-3 py-2 bg-muted text-muted-foreground font-medium hover:bg-muted/80 transition-colors"
              onClick={() => setTestOpen((o) => !o)}
            >
              <span>Sentry response</span>
              {testOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
            {testOpen && (
              <pre className="p-3 overflow-x-auto max-h-48 bg-slate-950 text-emerald-400 font-mono leading-relaxed">
                {testOutput.slice(0, 2000)}
              </pre>
            )}
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          Update "Trips Receiver Service URL" in Sentry Company Profile → API to point to this server.
        </p>
      </CardContent>
    </Card>
  )
}

// ─── TripLink Status Card ─────────────────────────────────────────────────────

function TripLinkCard() {
  const { data, isLoading, refetch } = useQuery<TripLinkStatus>({
    queryKey: ["triplink-status"],
    queryFn: () => fetch("/api/mta/triplink/status").then((r) => r.json()),
    refetchInterval: 30_000,
    staleTime: 10_000,
  })

  const stream = data?.stream
  const isConnected = stream?.connected
  const tripsTotal = (stream?.tripsReceived ?? 0) + (data?.poller?.tripsImported ?? 0)

  async function handleReconnect() {
    await fetch("/api/mta/triplink/reconnect", { method: "POST" })
    refetch()
  }

  return (
    <Card className={isConnected ? "border-primary/20 shadow-sm" : ""}>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Network className="h-5 w-5 text-primary" />
            <CardTitle>TripLink</CardTitle>
          </div>
          {isLoading ? (
            <Badge variant="outline" className="text-muted-foreground">
              <Loader2 className="h-3 w-3 mr-1 animate-spin" />Loading
            </Badge>
          ) : isConnected ? (
            <Badge className="bg-emerald-500 hover:bg-emerald-600">
              <span className="inline-block h-2 w-2 rounded-full bg-white mr-1.5 animate-pulse" />
              Connected
            </Badge>
          ) : (
            <Badge variant="outline" className="text-muted-foreground">
              <span className="inline-block h-2 w-2 rounded-full bg-slate-400 mr-1.5" />
              Disconnected
            </Badge>
          )}
        </div>
        <CardDescription>Primary Marketplace broker — real-time stream</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-muted-foreground block">Trips Imported</span>
            <span className="font-semibold text-lg">{isLoading ? "—" : tripsTotal}</span>
          </div>
          <div>
            <span className="text-muted-foreground block">Last Event</span>
            <span className="font-medium flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              {isLoading ? "—" : timeAgo(stream?.lastEventAt ?? null)}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block">Connect Attempts</span>
            <span className="font-medium">{isLoading ? "—" : (stream?.connectAttempts ?? 0)}</span>
          </div>
          <div>
            <span className="text-muted-foreground block">Auto-Book</span>
            <span className={`font-medium text-xs ${data?.booking?.discoveredMethod ? "text-emerald-600" : "text-amber-600"}`}>
              {isLoading ? "—" : data?.booking?.discoveredMethod ? "✓ Method found" : "⚠ Method pending"}
            </span>
          </div>
        </div>

        {stream?.lastError && (
          <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2 font-mono">
            {stream.lastError}
          </div>
        )}

        <div className="pt-3 border-t border-border flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleReconnect} className="flex-1">
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
            Reconnect Stream
          </Button>
          <Button variant="ghost" size="icon" onClick={() => refetch()} title="Refresh">
            <RefreshCw className="h-4 w-4" />
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          Provide the TripLink booking method name to enable auto-accept on driver match.
        </p>
      </CardContent>
    </Card>
  )
}

function BrokerPaymentDefaultsCard() {
  const queryClient = useQueryClient()
  const { data: settings } = useListMtaBrokerPaymentSettings({
    query: { queryKey: getListMtaBrokerPaymentSettingsQueryKey() },
  })
  const updateSettings = useUpdateMtaBrokerPaymentSettings()
  const [copays, setCopays] = React.useState<Record<string, string>>({})

  React.useEffect(() => {
    if (!settings) return
    setCopays((current) => {
      const next = { ...current }
      settings.forEach((setting) => {
        if (next[setting.broker] === undefined) {
          next[setting.broker] = (setting.defaultCopayCents / 100).toFixed(2)
        }
      })
      return next
    })
  }, [settings])

  const saveCopay = (broker: string) => {
    const dollars = Number(copays[broker] ?? "")
    const defaultCopayCents = Math.round(dollars * 100)
    if (!Number.isFinite(dollars) || dollars < 0 || !Number.isInteger(defaultCopayCents)) {
      return
    }
    updateSettings.mutate({ broker, data: { default_copay_cents: defaultCopayCents } }, {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getListMtaBrokerPaymentSettingsQueryKey() }),
    })
  }

  const brokers = [
    { id: "triplink", label: "TripLink" },
    { id: "myle", label: "MyLe" },
    { id: "sentry", label: "Sentry" },
  ]

  return (
    <Card className="lg:col-span-3 border-primary/20">
      <CardHeader>
        <div className="flex items-center gap-2">
          <WalletCards className="h-5 w-5 text-primary" />
          <CardTitle>Broker Payment Defaults</CardTitle>
        </div>
        <CardDescription>Default Copay is collected in cash by the driver and is inherited by new MTA orders unless their payment details are overridden.</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {brokers.map((broker) => (
          <div className="rounded-md border border-border p-3 space-y-2" key={broker.id}>
            <Label htmlFor={`broker-copay-${broker.id}`}>{broker.label} Default Copay ($)</Label>
            <div className="flex gap-2">
              <Input
                id={`broker-copay-${broker.id}`}
                inputMode="decimal"
                placeholder="0.00"
                value={copays[broker.id] ?? ""}
                onChange={(event) => setCopays((current) => ({ ...current, [broker.id]: event.target.value }))}
              />
              <Button
                size="icon"
                variant="outline"
                onClick={() => saveCopay(broker.id)}
                disabled={updateSettings.isPending}
                title={`Save ${broker.label} Copay`}
              >
                <Save className="h-4 w-4" />
              </Button>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Brokers() {
  const [copied, setCopied] = React.useState(false)
  const { role } = useAuth()

  const handleCopy = () => {
    navigator.clipboard.writeText("POST /api/mta/webhook/trip-request")
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight text-foreground">Brokers & Matching</h1>
        <p className="text-muted-foreground mt-1">
          Live connection status for all broker integrations. Auto-refreshes every 30 seconds.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        <MyleCard />
        <TripLinkCard />
        <SentryCard />
          {role !== "dispatcher" && <BrokerPaymentDefaultsCard />}
      </div>

      {/* Webhook Configuration */}
      <Card className="bg-slate-900 border-slate-800 text-slate-100">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-slate-100">
            <TerminalSquare className="h-5 w-5" />
            Webhook Configuration
          </CardTitle>
          <CardDescription className="text-slate-400">
            Endpoints for brokers to push trip requests directly to AT
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <p className="text-xs text-slate-400 mb-1.5 font-medium uppercase tracking-wide">Generic (JSON)</p>
            <div className="bg-slate-950 p-4 rounded-md border border-slate-800 flex items-center justify-between">
              <code className="text-emerald-400 font-mono text-sm">
                POST /api/mta/webhook/trip-request
              </code>
              <Button
                variant="ghost" size="sm"
                onClick={handleCopy}
                className="text-slate-300 hover:text-white hover:bg-slate-800"
              >
                {copied
                  ? <><CheckCircle2 className="h-4 w-4 mr-2 text-emerald-500" />Copied</>
                  : <><Copy className="h-4 w-4 mr-2" />Copy</>
                }
              </Button>
            </div>
          </div>

          <div>
            <p className="text-xs text-slate-400 mb-1.5 font-medium uppercase tracking-wide">Sentry (Transintel format)</p>
            <div className="bg-slate-950 p-3 rounded-md border border-slate-800 font-mono text-xs text-slate-300 space-y-1.5">
              <div>
                <span className="text-slate-500">Trip Receiver: </span>
                <span className="text-emerald-400">POST /api/sentry/trip?api_key=…</span>
              </div>
              <div>
                <span className="text-slate-500">Work Shifts: </span>
                <span className="text-sky-400">GET /api/sentry/work-shifts?api_key=…</span>
              </div>
              <div>
                <span className="text-slate-500">Vehicle Location: </span>
                <span className="text-sky-400">GET /api/sentry/vehicle-location?api_key=…</span>
              </div>
            </div>
          </div>

          <div className="mt-4 space-y-3">
            <h3 className="text-sm font-medium text-slate-300 flex items-center gap-2">
              <Shield className="h-4 w-4" />
              Security Requirements
            </h3>
            <ul className="text-sm text-slate-400 space-y-2 list-disc list-inside ml-4">
              <li>All requests must be made over HTTPS.</li>
              <li>Generic webhook requires a valid HMAC signature in the <code className="bg-slate-800 px-1 py-0.5 rounded">X-Broker-Signature</code> header.</li>
              <li>Sentry endpoints are validated via <code className="bg-slate-800 px-1 py-0.5 rounded">api_key</code> query parameter.</li>
            </ul>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

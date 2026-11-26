import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ShieldCheck, Loader2, Eye, EyeOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

interface LoginResponse {
  ok: boolean
  message?: string
  user?: string
}

export default function LoginPage() {
  const [password, setPassword] = React.useState("")
  const [showPassword, setShowPassword] = React.useState(false)
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
  const queryClient = useQueryClient()

  const login = useMutation<LoginResponse, Error, string>({
    mutationFn: async (pw: string) => {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pw }),
      })
      const data = (await res.json()) as LoginResponse
      if (!res.ok) throw new Error(data.message ?? "Login failed")
      return data
    },
    onSuccess: () => {
      // Invalidate auth state so the app re-checks /api/auth/me
      queryClient.invalidateQueries({ queryKey: ["auth-me"] })
    },
    onError: (err) => {
      setErrorMsg(err.message)
    },
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg(null)
    login.mutate(password)
  }

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6">
        {/* Branding */}
        <div className="text-center space-y-2">
          <div className="flex justify-center">
            <div className="h-14 w-14 rounded-2xl bg-primary flex items-center justify-center shadow-lg">
              <ShieldCheck className="h-8 w-8 text-primary-foreground" />
            </div>
          </div>
          <h1 className="text-2xl font-bold tracking-tight">AT Dispatch</h1>
          <p className="text-muted-foreground text-sm">Admin Panel — Sign in to continue</p>
        </div>

        {/* Login card */}
        <Card>
          <CardHeader className="pb-4">
            <CardTitle className="text-lg">Sign in</CardTitle>
            <CardDescription>Enter your admin password to access the panel</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <div className="relative">
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    placeholder="Enter password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoFocus
                    autoComplete="current-password"
                    className={errorMsg ? "border-destructive pr-10" : "pr-10"}
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showPassword
                      ? <EyeOff className="h-4 w-4" />
                      : <Eye className="h-4 w-4" />
                    }
                  </button>
                </div>
                {errorMsg && (
                  <p className="text-xs text-destructive">{errorMsg}</p>
                )}
              </div>

              <Button
                type="submit"
                className="w-full"
                disabled={!password || login.isPending}
              >
                {login.isPending
                  ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Signing in…</>
                  : "Sign in"
                }
              </Button>
            </form>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-muted-foreground">
          Accessible Transit Dispatch · Internal tool
        </p>
      </div>
    </div>
  )
}

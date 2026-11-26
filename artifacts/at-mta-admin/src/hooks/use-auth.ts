import { useQuery, useQueryClient } from "@tanstack/react-query"

interface AuthMe {
  authenticated: boolean
  user?: string
  role?: "administrator" | "financial_manager" | "dispatcher"
}

export function useAuth() {
  const { data, isLoading } = useQuery<AuthMe>({
    queryKey: ["auth-me"],
    queryFn: async () => {
      const res = await fetch("/api/auth/me")
      if (res.status === 401) return { authenticated: false }
      return res.json() as Promise<AuthMe>
    },
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  })

  return {
    isAuthenticated: data?.authenticated ?? false,
    isLoading,
    user: data?.user ?? null,
    role: data?.role ?? "administrator",
  }
}

export function useLogout() {
  const queryClient = useQueryClient()

  return async function logout() {
    await fetch("/api/auth/logout", { method: "POST" })
    queryClient.invalidateQueries({ queryKey: ["auth-me"] })
    queryClient.clear()
  }
}
